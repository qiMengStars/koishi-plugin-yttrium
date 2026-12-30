export type UnifiedQueryRoute =
  | { kind: 'direct_quote'; seq: number; note?: string }
  | { kind: 'fast_syntax'; query: string }
  | { kind: 'agent'; question: string; quoteOnlyHint: boolean }

const EXPLICIT_HASH_SEQ_RE = /^(?:(?:引用|定位)\s+)?#(\d{1,10})(?:\s+([\s\S]+))?$/
const EXPLICIT_VERB_SEQ_RE = /^(?:引用|定位)\s+(\d{1,10})(?:\s+([\s\S]+))?$/
const BARE_SEQ_WITH_NOTE_RE = /^(\d{1,10})(?:\s+([\s\S]+))?$/
const BARE_SEQ_ONLY_RE = /^(\d{1,7})$/
const FAST_SYNTAX_RE =
  /(?:^|\s)(?:from|user|mentions|at|reply|domain|has|after|before|on|in|min-react):|(?:^|\s)react>=?\d+/i
const QUOTE_INTENT_RE = /(?:原始消息引用|引用原消息|原话引用|定位原消息|引出来)/
const QUOTE_VERB_PREFIX_RE = /^(?:引用|定位)\s+/
const QUOTE_ALIAS_PREFIX_RE = /^[\/!！]?(?:引用|定位)(?:\s|$)/

function parsePositiveSeq(raw: string): number | null {
  const num = Number(raw)
  if (!Number.isSafeInteger(num) || num <= 0) return null
  return num
}

export function detectQuoteCommandAlias(rawContent: string | undefined): boolean {
  if (!rawContent) return false
  let text = rawContent.trim()
  while (true) {
    const next = text.replace(/^(?:<quote\b[^>]*\/>|<at\b[^>]*\/>|\s+)/i, '')
    if (next === text) break
    text = next
  }
  return QUOTE_ALIAS_PREFIX_RE.test(text)
}

export function classifyUnifiedQuery(
  rawInput: string,
  opts?: { forceFast?: boolean; preferQuoteOnly?: boolean },
): UnifiedQueryRoute {
  const trimmed = rawInput.trim()
  const preferQuoteOnly = Boolean(opts?.preferQuoteOnly)

  if (!opts?.forceFast) {
    const hashMatch = EXPLICIT_HASH_SEQ_RE.exec(trimmed)
    if (hashMatch) {
      const seq = parsePositiveSeq(hashMatch[1])
      if (seq !== null) {
        return { kind: 'direct_quote', seq, note: hashMatch[2]?.trim() || undefined }
      }
    }

    const verbMatch = EXPLICIT_VERB_SEQ_RE.exec(trimmed)
    if (verbMatch) {
      const seq = parsePositiveSeq(verbMatch[1])
      if (seq !== null) {
        return { kind: 'direct_quote', seq, note: verbMatch[2]?.trim() || undefined }
      }
    }

    if (preferQuoteOnly) {
      const bareNoteMatch = BARE_SEQ_WITH_NOTE_RE.exec(trimmed)
      if (bareNoteMatch) {
        const seq = parsePositiveSeq(bareNoteMatch[1])
        if (seq !== null) {
          return { kind: 'direct_quote', seq, note: bareNoteMatch[2]?.trim() || undefined }
        }
      }
    } else {
      const bareOnlyMatch = BARE_SEQ_ONLY_RE.exec(trimmed)
      if (bareOnlyMatch) {
        const seq = parsePositiveSeq(bareOnlyMatch[1])
        if (seq !== null) {
          return { kind: 'direct_quote', seq }
        }
      }
    }
  }

  if (opts?.forceFast || (!preferQuoteOnly && FAST_SYNTAX_RE.test(trimmed))) {
    return { kind: 'fast_syntax', query: trimmed }
  }

  const quoteOnlyHint =
    preferQuoteOnly || QUOTE_VERB_PREFIX_RE.test(trimmed) || QUOTE_INTENT_RE.test(trimmed)

  return {
    kind: 'agent',
    question: trimmed,
    quoteOnlyHint,
  }
}
