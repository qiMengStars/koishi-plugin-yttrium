import { combineAbortSignals } from '../utils/runtime'
import type { JsonMode, LlmConfig, LlmSlotConfig, TokenUsage } from '../types'

export type LlmRole = 'default' | 'summary' | 'search'

export interface ResolvedLlmSlot {
  baseUrl: string
  apiKey: string
  model: string
  maxInputTokens: number
  maxOutputTokens: number
  jsonMode: JsonMode
  temperature: number
  timeoutMs: number
  stream: boolean
  extraBody?: Record<string, unknown>
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: Array<{
    id: string
    type: 'function'
    function: { name: string; arguments: string }
  }>
  tool_call_id?: string
}

export interface ToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface ChatCompletionResponse {
  content: string
  toolCalls: Array<{
    id: string
    type: 'function'
    function: { name: string; arguments: string }
  }>
  model: string
  usage: TokenUsage
}

export interface ChatJsonResult<T> {
  data: T
  model: string
  usage: TokenUsage
  repaired: boolean
}

export interface LlmClientOptions {
  config: LlmConfig
  fetchFn?: typeof fetch
  retryDelayMs?: number
  onFallback?: (info: {
    fromBaseUrl: string
    fromModel: string
    toBaseUrl: string
    toModel: string
    reason: string
  }) => void
}

interface OpenAiChatResponse {
  model?: string
  choices?: Array<{
    finish_reason?: string | null
    message?: {
      content?: string | null
      reasoning_content?: string | null
      tool_calls?: Array<{
        id: string
        type: 'function'
        function: { name: string; arguments: string }
      }>
    }
  }>
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
    prompt_tokens_details?: { cached_tokens?: number }
  }
}

interface OpenAiStreamChunk {
  model?: string
  error?: { message?: string; code?: string | number } | string
  choices?: Array<{
    finish_reason?: string | null
    delta?: {
      content?: string | null
      reasoning_content?: string | null
      tool_calls?: Array<{
        index?: number
        id?: string
        type?: 'function'
        function?: { name?: string; arguments?: string }
      }>
    }
  }>
  usage?: OpenAiChatResponse['usage']
}

function parseSseText(rawText: string, fallbackModel: string): ChatCompletionResponse {
  const acc = createSseAccumulator(fallbackModel)
  for (const line of rawText.split(/\r?\n/)) {
    acc.feedLine(line)
  }
  return acc.finish()
}

function createSseAccumulator(fallbackModel: string) {
  let model = fallbackModel
  let sawChunk = false
  let finishReason: string | null = null
  let reasoningChars = 0
  const contentParts: string[] = []
  const toolCallMap = new Map<number, { id: string; type: 'function'; function: { name: string; arguments: string } }>()
  let usage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }

  return {
    feedLine(rawLine: string) {
      const line = rawLine.trim()
      if (!line.startsWith('data:')) return
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') return
      const chunk = JSON.parse(payload) as OpenAiStreamChunk
      if (chunk.error) {
        const msg =
          typeof chunk.error === 'string'
            ? chunk.error
            : chunk.error.message ?? JSON.stringify(chunk.error)
        throw new Error(`LLM stream error: ${msg}`)
      }
      sawChunk = true
      if (chunk.model) model = chunk.model
      if (chunk.usage) {
        usage = {
          promptTokens: Number(chunk.usage.prompt_tokens ?? usage.promptTokens),
          completionTokens: Number(chunk.usage.completion_tokens ?? usage.completionTokens),
          totalTokens: Number(chunk.usage.total_tokens ?? usage.totalTokens),
          ...(chunk.usage.prompt_tokens_details?.cached_tokens !== undefined
            ? { cachedTokens: Number(chunk.usage.prompt_tokens_details.cached_tokens) }
            : {}),
        }
      }
      const choice = chunk.choices?.[0]
      if (choice?.finish_reason) {
        finishReason = choice.finish_reason
      }
      const delta = choice?.delta
      if (typeof delta?.reasoning_content === 'string') {
        reasoningChars += delta.reasoning_content.length
      }
      if (typeof delta?.content === 'string') {
        contentParts.push(delta.content)
      }
      if (Array.isArray(delta?.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === 'number' ? tc.index : 0
          let entry = toolCallMap.get(idx)
          if (!entry) {
            entry = { id: '', type: 'function', function: { name: '', arguments: '' } }
            toolCallMap.set(idx, entry)
          }
          if (tc.id) entry.id = tc.id
          if (tc.function?.name) entry.function.name += tc.function.name
          if (tc.function?.arguments) entry.function.arguments += tc.function.arguments
        }
      }
    },
    finish(): ChatCompletionResponse {
      const toolCalls = [...toolCallMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, v]) => v)
      const content = contentParts.join('')
      if (!sawChunk && content.length === 0 && toolCalls.length === 0) {
        throw new Error('LLM stream ended with empty response')
      }
      if (content.trim().length === 0 && toolCalls.length === 0) {
        throw new Error(
          `LLM returned empty content (finish_reason=${finishReason ?? 'unknown'}, reasoning_chars=${reasoningChars})`,
        )
      }
      return {
        content,
        toolCalls,
        model,
        usage,
      }
    },
  }
}

async function readChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs?: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!idleTimeoutMs || idleTimeoutMs <= 0) {
    return reader.read()
  }
  const readPromise = reader.read()
  readPromise.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`LLM stream stalled after ${idleTimeoutMs}ms`))
    }, idleTimeoutMs)
  })
  try {
    return await Promise.race([readPromise, timeoutPromise])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function parseSseResponse(
  res: Response,
  fallbackModel: string,
  idleTimeoutMs?: number,
): Promise<ChatCompletionResponse> {
  if (!res.body) {
    return parseSseText(await res.text(), fallbackModel)
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder('utf-8')
  const acc = createSseAccumulator(fallbackModel)
  let buffer = ''
  let completed = false
  try {
    while (true) {
      const { value, done } = await readChunkWithIdleTimeout(reader, idleTimeoutMs)
      if (done) {
        completed = true
        break
      }
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        acc.feedLine(line)
      }
    }
    buffer += decoder.decode()
    if (buffer) {
      for (const line of buffer.split(/\r?\n/)) {
        acc.feedLine(line)
      }
    }
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => {})
    }
    try {
      reader.releaseLock()
    } catch {
      // Ignore if stream was already released or errored
    }
  }
  return acc.finish()
}

export function stripThinkingAndFences(raw: string): string {
  // Remove complete <think>...</think> blocks and any trailing unclosed <think>
  let text = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<think>[\s\S]*$/i, '').trim()

  const fenceMatch = /^```(?:json|JSON)?\s*\r?\n([\s\S]*?)\r?\n```$/.exec(text)
  if (fenceMatch) {
    return fenceMatch[1].trim()
  }

  // Fallback: extract first fenced JSON block when prose wraps the JSON
  const innerFence = /```(?:json|JSON)\s*\r?\n([\s\S]*?)\r?\n```/.exec(text)
  if (innerFence) {
    return innerFence[1].trim()
  }

  // Fallback: slice from first '{' to last '}' if surrounded by chatter (including trailing chatter when firstBrace === 0)
  const firstBrace = text.indexOf('{')
  const lastBrace = text.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace && (firstBrace > 0 || lastBrace < text.length - 1)) {
    text = text.slice(firstBrace, lastBrace + 1).trim()
  }
  return text
}

function normalizeEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (!trimmed) {
    throw new Error('LLM baseUrl is not configured')
  }
  return trimmed.endsWith('/chat/completions') ? trimmed : `${trimmed}/chat/completions`
}

function mergeUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  const cached = (a.cachedTokens ?? 0) + (b.cachedTokens ?? 0)
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    ...(cached > 0 ? { cachedTokens: cached } : {}),
  }
}

function isResponseFormatUnsupportedError(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 422) return false
  return /response_format|json_object|structured|unsupported/i.test(bodyText)
}

function isFastNetworkError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  if (/^LLM request failed \(\d{3}\)/.test(msg)) return false
  return /fetch failed|ECONNRESET|ETIMEDOUT|ConnectTimeoutError|UND_ERR_|socket|terminated|network/i.test(msg)
}

function isTransientSlotError(err: unknown): boolean {
  if (isFastNetworkError(err)) return true
  const msg = err instanceof Error ? err.message : String(err)
  if (/LLM request failed \((408|429|500|502|503|504)\)/.test(msg)) return true
  if (/LLM returned empty content|LLM stream ended with empty response|LLM stream stalled/i.test(msg)) {
    return true
  }
  return false
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error('LLM request aborted'))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('LLM request aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export class LlmClient {
  private readonly config: LlmConfig
  private readonly fetchFn: typeof fetch
  private readonly retryDelayMs: number
  private readonly onFallback?: LlmClientOptions['onFallback']
  private readonly noJsonFormatKeys = new Set<string>()

  constructor(options: LlmClientOptions) {
    this.config = options.config
    this.fetchFn = options.fetchFn ?? fetch
    this.retryDelayMs = options.retryDelayMs ?? 800
    this.onFallback = options.onFallback
  }

  resolveSlot(role: LlmRole = 'default'): ResolvedLlmSlot {
    const base = this.config.default
    const override: LlmSlotConfig | undefined =
      role === 'summary' ? this.config.summary : role === 'search' ? this.config.search : undefined

    return {
      baseUrl: (override?.baseUrl?.trim() || base.baseUrl).trim(),
      apiKey: override?.apiKey !== undefined && override.apiKey !== '' ? override.apiKey : base.apiKey,
      model: (override?.model?.trim() || base.model).trim(),
      maxInputTokens: override?.maxInputTokens ?? base.maxInputTokens,
      maxOutputTokens: override?.maxOutputTokens ?? base.maxOutputTokens ?? 16_384,
      jsonMode: override?.jsonMode ?? base.jsonMode,
      temperature: override?.temperature ?? base.temperature,
      timeoutMs: override?.timeoutMs ?? base.timeoutMs,
      stream: override?.stream ?? base.stream ?? true,
      extraBody:
        base.extraBody || override?.extraBody
          ? { ...(base.extraBody ?? {}), ...(override?.extraBody ?? {}) }
          : undefined,
    }
  }

  resolveCandidateSlots(role: LlmRole = 'default'): ResolvedLlmSlot[] {
    const primary = this.resolveSlot(role)
    const candidates: ResolvedLlmSlot[] = [primary]
    const seen = new Set<string>([`${primary.baseUrl}|${primary.apiKey}|${primary.model}`])

    for (const fb of this.config.fallbacks ?? []) {
      const merged: ResolvedLlmSlot = {
        baseUrl: (fb.baseUrl?.trim() || primary.baseUrl).trim(),
        apiKey: fb.apiKey !== undefined && fb.apiKey !== '' ? fb.apiKey : primary.apiKey,
        model: (fb.model?.trim() || primary.model).trim(),
        maxInputTokens: fb.maxInputTokens ?? primary.maxInputTokens,
        maxOutputTokens: fb.maxOutputTokens ?? primary.maxOutputTokens,
        jsonMode: fb.jsonMode ?? primary.jsonMode,
        temperature: fb.temperature ?? primary.temperature,
        timeoutMs: fb.timeoutMs ?? primary.timeoutMs,
        stream: fb.stream ?? primary.stream,
        extraBody:
          primary.extraBody || fb.extraBody
            ? { ...(primary.extraBody ?? {}), ...(fb.extraBody ?? {}) }
            : undefined,
      }
      if (!merged.baseUrl) continue
      const key = `${merged.baseUrl}|${merged.apiKey}|${merged.model}`
      if (seen.has(key)) continue
      seen.add(key)
      candidates.push(merged)
    }

    return candidates
  }

  private async executeSlot(
    slot: ResolvedLlmSlot,
    params: {
      messages: ChatMessage[]
      tools?: ToolDefinition[]
      forceJsonObject?: boolean
      signal?: AbortSignal
    },
  ): Promise<ChatCompletionResponse> {
    const endpoint = normalizeEndpoint(slot.baseUrl)
    const modelKey = `${endpoint}|${slot.model}`

    const wantJsonObject =
      params.forceJsonObject === true &&
      slot.jsonMode !== 'prompt' &&
      !(slot.jsonMode === 'auto' && this.noJsonFormatKeys.has(modelKey))

    const runRequest = async (
      useJsonObject: boolean,
    ): Promise<
      | { ok: true; response: ChatCompletionResponse }
      | { ok: false; status: number; text: string }
    > => {
      const body: Record<string, unknown> = {
        ...(slot.extraBody ?? {}),
        model: slot.model,
        messages: params.messages,
        temperature: slot.temperature,
      }
      if (slot.maxOutputTokens > 0 && body.max_tokens === undefined) {
        body.max_tokens = slot.maxOutputTokens
      }
      if (slot.stream) {
        body.stream = true
      }
      if (params.tools && params.tools.length > 0) {
        body.tools = params.tools
      }
      if (useJsonObject) {
        body.response_format = { type: 'json_object' }
      }

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      }
      if (slot.apiKey) {
        headers.Authorization = `Bearer ${slot.apiKey}`
      }

      const { signal, cleanup } = combineAbortSignals(params.signal, slot.timeoutMs)
      try {
        const res = await this.fetchFn(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal,
        })
        if (!res.ok) {
          const text = await res.text()
          return { ok: false, status: res.status, text }
        }
        const ct = (res.headers.get('content-type') ?? '').toLowerCase()
        if (ct.includes('text/event-stream')) {
          const idleTimeoutMs = slot.timeoutMs > 0 ? Math.min(60_000, Math.max(1, Math.floor(slot.timeoutMs / 2))) : 0
          return { ok: true, response: await parseSseResponse(res, slot.model, idleTimeoutMs) }
        }
        const text = await res.text()
        if (text.trimStart().startsWith('data:')) {
          return { ok: true, response: parseSseText(text, slot.model) }
        }
        const parsed = JSON.parse(text) as OpenAiChatResponse
        const choice = parsed.choices?.[0]
        const msg = choice?.message
        if (!msg) {
          throw new Error('LLM response contained no choices[0].message')
        }
        const content = typeof msg.content === 'string' ? msg.content : ''
        const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : []
        if (content.trim().length === 0 && toolCalls.length === 0) {
          const rcLen = typeof msg.reasoning_content === 'string' ? msg.reasoning_content.length : 0
          throw new Error(
            `LLM returned empty content (finish_reason=${choice?.finish_reason ?? 'unknown'}, reasoning_chars=${rcLen})`,
          )
        }
        const usage: TokenUsage = {
          promptTokens: Number(parsed.usage?.prompt_tokens ?? 0),
          completionTokens: Number(parsed.usage?.completion_tokens ?? 0),
          totalTokens: Number(parsed.usage?.total_tokens ?? 0),
          ...(parsed.usage?.prompt_tokens_details?.cached_tokens !== undefined
            ? { cachedTokens: Number(parsed.usage.prompt_tokens_details.cached_tokens) }
            : {}),
        }
        return {
          ok: true,
          response: {
            content,
            toolCalls,
            model: parsed.model || slot.model,
            usage,
          },
        }
      } finally {
        cleanup()
      }
    }

    let attempt = await runRequest(wantJsonObject)
    if (
      !attempt.ok &&
      wantJsonObject &&
      slot.jsonMode === 'auto' &&
      isResponseFormatUnsupportedError(attempt.status, attempt.text)
    ) {
      // Cache capability downgrade so subsequent calls skip the failing probe
      this.noJsonFormatKeys.add(modelKey)
      attempt = await runRequest(false)
    }

    if (!attempt.ok) {
      throw new Error(`LLM request failed (${attempt.status}): ${attempt.text.slice(0, 300)}`)
    }
    return attempt.response
  }

  async chatCompletion(params: {
    role?: LlmRole
    messages: ChatMessage[]
    tools?: ToolDefinition[]
    forceJsonObject?: boolean
    signal?: AbortSignal
  }): Promise<ChatCompletionResponse> {
    const candidates = this.resolveCandidateSlots(params.role ?? 'default')
    if (params.signal?.aborted) {
      throw params.signal.reason ?? new Error('LLM request aborted')
    }

    const errors: string[] = []
    for (let i = 0; i < candidates.length; i += 1) {
      const slot = candidates[i]
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          return await this.executeSlot(slot, params)
        } catch (err) {
          if (params.signal?.aborted) {
            throw err
          }
          const maxRetries = isFastNetworkError(err) ? 2 : isTransientSlotError(err) ? 1 : 0
          if (attempt < maxRetries) {
            await sleepWithSignal(this.retryDelayMs, params.signal)
            continue
          }
          const reason = err instanceof Error ? err.message : String(err)
          errors.push(reason)
          const next = candidates[i + 1]
          if (next) {
            this.onFallback?.({
              fromBaseUrl: slot.baseUrl,
              fromModel: slot.model,
              toBaseUrl: next.baseUrl,
              toModel: next.model,
              reason,
            })
          }
          break
        }
      }
    }

    if (candidates.length === 1) {
      throw new Error(errors[0] ?? 'LLM request failed')
    }
    throw new Error(
      `LLM request failed on all ${candidates.length} endpoints (primary: ${errors[0]}; last: ${errors[errors.length - 1]})`,
    )
  }

  async chatJson<T>(params: {
    role?: LlmRole
    systemPrompt: string
    userPrompt: string
    validate: (raw: unknown) => T
    signal?: AbortSignal
  }): Promise<ChatJsonResult<T>> {
    // Keep static system prompt first to maximize cross-vendor prefix cache hits
    const messages: ChatMessage[] = [
      { role: 'system', content: params.systemPrompt },
      { role: 'user', content: params.userPrompt },
    ]

    const first = await this.chatCompletion({
      role: params.role ?? 'default',
      messages,
      forceJsonObject: true,
      signal: params.signal,
    })

    let totalUsage = first.usage
    let firstError: string

    try {
      const cleaned = stripThinkingAndFences(first.content)
      const json = JSON.parse(cleaned)
      return {
        data: params.validate(json),
        model: first.model,
        usage: totalUsage,
        repaired: false,
      }
    } catch (err) {
      firstError = err instanceof Error ? err.message : String(err)
    }

    // Single targeted repair retry feeding back the exact parse/validation error
    const repairMessages: ChatMessage[] = [
      ...messages,
      { role: 'assistant', content: first.content },
      {
        role: 'user',
        content: `上一条 JSON 输出未通过校验：${firstError}\n请仅输出修正后的合法 JSON 对象，不要包含任何解释或多余文字。`,
      },
    ]

    const second = await this.chatCompletion({
      role: params.role ?? 'default',
      messages: repairMessages,
      forceJsonObject: true,
      signal: params.signal,
    })
    totalUsage = mergeUsage(totalUsage, second.usage)

    const cleanedSecond = stripThinkingAndFences(second.content)
    const jsonSecond = JSON.parse(cleanedSecond)
    return {
      data: params.validate(jsonSecond),
      model: second.model,
      usage: totalUsage,
      repaired: true,
    }
  }
}
