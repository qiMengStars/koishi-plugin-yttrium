import { describe, expect, it, vi } from 'vitest'
import { LlmClient, stripThinkingAndFences } from '../src/llm/client'
import { DEFAULT_CONFIG } from '../src/types'

describe('LlmClient', () => {
  it('strips thinking blocks, markdown fences, and surrounding chatter', () => {
    const raw = `<think>reasoning here</think>\n\`\`\`json\n{"ok":true}\n\`\`\``
    expect(stripThinkingAndFences(raw)).toBe('{"ok":true}')
    expect(stripThinkingAndFences('结果如下：{"a":1} 完毕')).toBe('{"a":1}')
    expect(stripThinkingAndFences('{"ok":true} 附带说明')).toBe('{"ok":true}')
  })

  it('auto-downgrades response_format on 400 and caches the downgrade per endpoint+model', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      bodies.push(body)
      if (body.response_format) {
        return new Response(JSON.stringify({ error: { message: 'response_format is unsupported' } }), {
          status: 400,
        })
      }
      return new Response(
        JSON.stringify({
          model: 'test-model',
          choices: [{ message: { content: '{"v":1}' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch

    const client = new LlmClient({
      config: {
        default: {
          ...DEFAULT_CONFIG.llm.default,
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-test',
          model: 'test-model',
          jsonMode: 'auto',
        },
      },
      fetchFn,
    })

    const r1 = await client.chatJson({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      validate: (raw) => raw as { v: number },
    })
    expect(r1.data).toEqual({ v: 1 })
    expect(bodies).toHaveLength(2)
    expect(bodies[0].response_format).toEqual({ type: 'json_object' })
    expect(bodies[1].response_format).toBeUndefined()

    // Second call skips response_format immediately thanks to cached downgrade
    await client.chatJson({
      systemPrompt: 'sys',
      userPrompt: 'usr2',
      validate: (raw) => raw as { v: number },
    })
    expect(bodies).toHaveLength(3)
    expect(bodies[2].response_format).toBeUndefined()
  })

  it('performs one targeted repair retry on invalid JSON and supports slot overrides', async () => {
    let calls = 0
    const seenModels: string[] = []
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { model: string }
      seenModels.push(body.model)
      calls += 1
      const content = calls === 1 ? '{"topics":"not-an-array"}' : '{"topics":[]}'
      return new Response(
        JSON.stringify({
          model: body.model,
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch

    const client = new LlmClient({
      config: {
        default: {
          ...DEFAULT_CONFIG.llm.default,
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-test',
          model: 'main-model',
        },
        summary: {
          model: 'cheap-summary-model',
        },
      },
      fetchFn,
    })

    const res = await client.chatJson({
      role: 'summary',
      systemPrompt: 'static sys',
      userPrompt: 'data',
      validate: (raw) => {
        const obj = raw as { topics?: unknown }
        if (!Array.isArray(obj.topics)) throw new Error('topics must be array')
        return obj as { topics: unknown[] }
      },
    })

    expect(res.repaired).toBe(true)
    expect(res.data).toEqual({ topics: [] })
    expect(res.usage.totalTokens).toBe(60)
    expect(seenModels).toEqual(['cheap-summary-model', 'cheap-summary-model'])
  })

  it('falls back to backup slot on primary failure, respects abort signal, and reports combined errors', async () => {
    const calledUrls: string[] = []
    const fallbacks: Array<{ from: string; to: string }> = []
    const fetchFn = vi.fn(async (url: string | URL | Request) => {
      const u = String(url)
      calledUrls.push(u)
      if (u.includes('primary.example.com')) {
        return new Response(JSON.stringify({ error: { code: 'invalid_api_key' } }), { status: 401 })
      }
      return new Response(
        JSON.stringify({
          model: 'backup-model',
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch

    const client = new LlmClient({
      config: {
        default: {
          ...DEFAULT_CONFIG.llm.default,
          baseUrl: 'https://primary.example.com/v1',
          apiKey: 'bad-key',
          model: 'primary-model',
        },
        fallbacks: [
          {
            baseUrl: 'https://backup.example.com/v1',
            apiKey: 'good-key',
            model: 'backup-model',
          },
        ],
      },
      fetchFn,
      onFallback: (info) => fallbacks.push({ from: info.fromBaseUrl, to: info.toBaseUrl }),
    })

    const ok = await client.chatJson({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      validate: (raw) => raw as { ok: boolean },
    })
    expect(ok.data).toEqual({ ok: true })
    expect(ok.model).toBe('backup-model')
    expect(calledUrls).toEqual([
      'https://primary.example.com/v1/chat/completions',
      'https://backup.example.com/v1/chat/completions',
    ])
    expect(fallbacks).toHaveLength(1)

    // Pre-aborted signal must not hit fallback
    const ac = new AbortController()
    ac.abort(new Error('cancelled'))
    await expect(
      client.chatCompletion({ messages: [{ role: 'user', content: 'hi' }], signal: ac.signal }),
    ).rejects.toThrow()
    expect(calledUrls).toHaveLength(2)

    // All endpoints failing produces a combined error message
    const failClient = new LlmClient({
      retryDelayMs: 0,
      config: {
        default: {
          ...DEFAULT_CONFIG.llm.default,
          baseUrl: 'https://primary.example.com/v1',
          apiKey: 'bad',
          model: 'm1',
        },
        fallbacks: [{ baseUrl: 'https://primary2.example.com/v1', apiKey: 'bad2', model: 'm2' }],
      },
      fetchFn: vi.fn(async () => new Response('down', { status: 503 })) as unknown as typeof fetch,
    })
    await expect(
      failClient.chatCompletion({ messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toThrow(/all 2 endpoints/)
  })

  it('parses SSE streaming responses with fragmented content, tool_calls, and falls back on inline stream errors', async () => {
    const encoder = new TextEncoder()
    const sseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunks = [
          'data: {"model":"stream-model","choices":[{"delta":{"content":"{\\"ok\\":"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"true}","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"search","arguments":"{\\"q\\":"}}]}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"hi\\"}"}}]}}],"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20}}\n\n',
          'data: [DONE]\n\n',
        ]
        for (const c of chunks) controller.enqueue(encoder.encode(c))
        controller.close()
      },
    })

    const client = new LlmClient({
      config: {
        default: {
          ...DEFAULT_CONFIG.llm.default,
          baseUrl: 'https://primary.example.com/v1',
          apiKey: 'sk-1',
          model: 'm1',
          stream: true,
        },
      },
      fetchFn: vi.fn(async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { stream?: boolean; max_tokens?: number }
        expect(body.stream).toBe(true)
        expect(body.max_tokens).toBe(16_384)
        return new Response(sseBody, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        })
      }) as unknown as typeof fetch,
    })

    const res = await client.chatCompletion({ messages: [{ role: 'user', content: 'hi' }] })
    expect(res.model).toBe('stream-model')
    expect(res.content).toBe('{"ok":true}')
    expect(res.toolCalls).toEqual([
      { id: 'call_1', type: 'function', function: { name: 'search', arguments: '{"q":"hi"}' } },
    ])
    expect(res.usage.totalTokens).toBe(20)

    // Reasoning-only truncated stream (empty content, finish_reason=length) rejects clearly and triggers fallback
    const reasons: string[] = []
    const fbClient = new LlmClient({
      retryDelayMs: 0,
      config: {
        default: {
          ...DEFAULT_CONFIG.llm.default,
          baseUrl: 'https://primary.example.com/v1',
          apiKey: 'sk-1',
          model: 'm1',
          stream: true,
        },
        fallbacks: [{ baseUrl: 'https://backup.example.com/v1', apiKey: 'sk-2', model: 'm2' }],
      },
      onFallback: (info) => reasons.push(info.reason),
      fetchFn: vi.fn(async (url) => {
        if (String(url).includes('primary.example.com')) {
          return new Response(
            'data: {"choices":[{"delta":{"reasoning_content":"thinking..."},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )
        }
        return new Response(
          'data: {"model":"m2","choices":[{"delta":{"content":"{\\"ok\\":true}"}}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }) as unknown as typeof fetch,
    })
    const fbRes = await fbClient.chatJson({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      validate: (raw) => raw as { ok: boolean },
    })
    expect(fbRes.model).toBe('m2')
    expect(fbRes.data).toEqual({ ok: true })
    expect(reasons[0]).toMatch(/empty content.*finish_reason=length.*reasoning_chars=11/)
  })

  it('retries fast network errors twice, other transient errors once, skips retry on 401, and falls back after exhaustion', async () => {
    // 1. Two transient fetch failures recover on attempt 3 without triggering fallback
    const calls1: string[] = []
    const onFallback1 = vi.fn()
    let attempt1 = 0
    const retryOkClient = new LlmClient({
      retryDelayMs: 0,
      onFallback: onFallback1,
      config: {
        default: {
          ...DEFAULT_CONFIG.llm.default,
          baseUrl: 'https://primary.example.com/v1',
          apiKey: 'sk-1',
          model: 'm1',
          stream: false,
        },
        fallbacks: [{ baseUrl: 'https://backup.example.com/v1', apiKey: 'sk-2', model: 'm2' }],
      },
      fetchFn: vi.fn(async (url) => {
        calls1.push(String(url))
        attempt1 += 1
        if (attempt1 <= 2) throw new TypeError('fetch failed')
        return new Response(
          JSON.stringify({
            model: 'm1',
            choices: [{ message: { content: '{"ok":true}' } }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200 },
        )
      }) as unknown as typeof fetch,
    })
    const okRes = await retryOkClient.chatCompletion({ messages: [{ role: 'user', content: 'hi' }] })
    expect(okRes.model).toBe('m1')
    expect(calls1).toEqual([
      'https://primary.example.com/v1/chat/completions',
      'https://primary.example.com/v1/chat/completions',
      'https://primary.example.com/v1/chat/completions',
    ])
    expect(onFallback1).not.toHaveBeenCalled()

    // 2. Permanent 401 does NOT retry primary and immediately falls back
    const calls2: string[] = []
    const authFailClient = new LlmClient({
      retryDelayMs: 0,
      config: {
        default: {
          ...DEFAULT_CONFIG.llm.default,
          baseUrl: 'https://primary.example.com/v1',
          apiKey: 'bad',
          model: 'm1',
          stream: false,
        },
        fallbacks: [{ baseUrl: 'https://backup.example.com/v1', apiKey: 'good', model: 'm2' }],
      },
      fetchFn: vi.fn(async (url) => {
        const u = String(url)
        calls2.push(u)
        if (u.includes('primary.example.com')) {
          return new Response('unauthorized', { status: 401 })
        }
        return new Response(
          JSON.stringify({
            model: 'm2',
            choices: [{ message: { content: '{"ok":true}' } }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200 },
        )
      }) as unknown as typeof fetch,
    })
    const authRes = await authFailClient.chatCompletion({ messages: [{ role: 'user', content: 'hi' }] })
    expect(authRes.model).toBe('m2')
    expect(calls2).toEqual([
      'https://primary.example.com/v1/chat/completions',
      'https://backup.example.com/v1/chat/completions',
    ])

    // 3. Exhausted transient empty-content retries on primary fall back to backup
    const calls3: string[] = []
    const onFallback3 = vi.fn()
    const exhaustClient = new LlmClient({
      retryDelayMs: 0,
      onFallback: onFallback3,
      config: {
        default: {
          ...DEFAULT_CONFIG.llm.default,
          baseUrl: 'https://primary.example.com/v1',
          apiKey: 'sk-1',
          model: 'm1',
          stream: true,
        },
        fallbacks: [{ baseUrl: 'https://backup.example.com/v1', apiKey: 'sk-2', model: 'm2' }],
      },
      fetchFn: vi.fn(async (url) => {
        const u = String(url)
        calls3.push(u)
        if (u.includes('primary.example.com')) {
          return new Response(
            'data: {"choices":[{"delta":{"reasoning_content":"hmm"}}]}\n\ndata: [DONE]\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )
        }
        return new Response(
          'data: {"model":"m2","choices":[{"delta":{"content":"{\\"ok\\":true}"}}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }) as unknown as typeof fetch,
    })
    const exRes = await exhaustClient.chatCompletion({ messages: [{ role: 'user', content: 'hi' }] })
    expect(exRes.model).toBe('m2')
    expect(calls3).toEqual([
      'https://primary.example.com/v1/chat/completions',
      'https://primary.example.com/v1/chat/completions',
      'https://backup.example.com/v1/chat/completions',
    ])
    expect(onFallback3).toHaveBeenCalledTimes(1)
  })

  it('handles stalled SSE streams cleanly without lock error and does not misclassify HTTP 400 body text as network error', async () => {
    // 1. Stalled SSE stream triggers idle timeout, cancels reader safely, retries once on primary, and succeeds
    let stallAttempt = 0
    const onFallbackStall = vi.fn()
    const stallClient = new LlmClient({
      retryDelayMs: 0,
      onFallback: onFallbackStall,
      config: {
        default: {
          ...DEFAULT_CONFIG.llm.default,
          baseUrl: 'https://primary.example.com/v1',
          apiKey: 'sk-1',
          model: 'm1',
          timeoutMs: 100,
          stream: true,
        },
        fallbacks: [{ baseUrl: 'https://backup.example.com/v1', apiKey: 'sk-2', model: 'm2' }],
      },
      fetchFn: vi.fn(async () => {
        stallAttempt += 1
        if (stallAttempt === 1) {
          const stalled = new ReadableStream<Uint8Array>({
            start() {
              // Never emits or closes; idleTimeoutMs (~50ms) must fire cleanly
            },
          })
          return new Response(stalled, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          })
        }
        return new Response(
          'data: {"model":"m1","choices":[{"delta":{"content":"{\\"ok\\":true}"}}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }) as unknown as typeof fetch,
    })
    const stallRes = await stallClient.chatCompletion({ messages: [{ role: 'user', content: 'hi' }] })
    expect(stallRes.model).toBe('m1')
    expect(stallAttempt).toBe(2)
    expect(onFallbackStall).not.toHaveBeenCalled()

    // 2. HTTP 400 whose body mentions "network" / "terminated" must NOT retry primary
    const badReqCalls: string[] = []
    const badReqClient = new LlmClient({
      retryDelayMs: 0,
      config: {
        default: {
          ...DEFAULT_CONFIG.llm.default,
          baseUrl: 'https://primary.example.com/v1',
          apiKey: 'sk-1',
          model: 'm1',
          stream: false,
        },
        fallbacks: [{ baseUrl: 'https://backup.example.com/v1', apiKey: 'sk-2', model: 'm2' }],
      },
      fetchFn: vi.fn(async (url) => {
        const u = String(url)
        badReqCalls.push(u)
        if (u.includes('primary.example.com')) {
          return new Response('bad request: network field terminated invalid', { status: 400 })
        }
        return new Response(
          JSON.stringify({
            model: 'm2',
            choices: [{ message: { content: '{"ok":true}' } }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200 },
        )
      }) as unknown as typeof fetch,
    })
    const badReqRes = await badReqClient.chatCompletion({ messages: [{ role: 'user', content: 'hi' }] })
    expect(badReqRes.model).toBe('m2')
    expect(badReqCalls).toEqual([
      'https://primary.example.com/v1/chat/completions',
      'https://backup.example.com/v1/chat/completions',
    ])
  })
})
