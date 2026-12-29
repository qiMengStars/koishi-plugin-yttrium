import { combineAbortSignals } from '../utils/runtime'
import type { JsonMode, LlmConfig, LlmSlotConfig, TokenUsage } from '../types'

export type LlmRole = 'default' | 'summary' | 'search'

export interface ResolvedLlmSlot {
  baseUrl: string
  apiKey: string
  model: string
  maxInputTokens: number
  jsonMode: JsonMode
  temperature: number
  timeoutMs: number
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

export class LlmClient {
  private readonly config: LlmConfig
  private readonly fetchFn: typeof fetch
  private readonly onFallback?: LlmClientOptions['onFallback']
  private readonly noJsonFormatKeys = new Set<string>()

  constructor(options: LlmClientOptions) {
    this.config = options.config
    this.fetchFn = options.fetchFn ?? fetch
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
      jsonMode: override?.jsonMode ?? base.jsonMode,
      temperature: override?.temperature ?? base.temperature,
      timeoutMs: override?.timeoutMs ?? base.timeoutMs,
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
        jsonMode: fb.jsonMode ?? primary.jsonMode,
        temperature: fb.temperature ?? primary.temperature,
        timeoutMs: fb.timeoutMs ?? primary.timeoutMs,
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

    const runRequest = async (useJsonObject: boolean): Promise<{ ok: boolean; status: number; text: string }> => {
      const body: Record<string, unknown> = {
        ...(slot.extraBody ?? {}),
        model: slot.model,
        messages: params.messages,
        temperature: slot.temperature,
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
        const text = await res.text()
        return { ok: res.ok, status: res.status, text }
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

    const parsed = JSON.parse(attempt.text) as OpenAiChatResponse
    const msg = parsed.choices?.[0]?.message
    if (!msg) {
      throw new Error('LLM response contained no choices[0].message')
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
      content: typeof msg.content === 'string' ? msg.content : '',
      toolCalls: Array.isArray(msg.tool_calls) ? msg.tool_calls : [],
      model: parsed.model || slot.model,
      usage,
    }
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
      try {
        return await this.executeSlot(slot, params)
      } catch (err) {
        if (params.signal?.aborted) {
          throw err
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
          continue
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
