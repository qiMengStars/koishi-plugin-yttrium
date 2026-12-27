import { describe, expect, it } from 'vitest'
import {
  escapeHtml,
  estimateTokens,
  formatMessageSemantics,
  normalizeSearchText,
  sanitizeDisplayName,
  sanitizeHttpUrl,
  stripThinkBlocks,
  truncateGraphemes,
} from '../src/utils/sanitize'
import type { EnrichedMessage } from '../src/types'

function makeMsg(overrides: Partial<EnrichedMessage>): EnrichedMessage {
  return {
    seq: 1,
    guild_id: '1001',
    msg_id: 'm1',
    message_seq: 1,
    channel_id: '1001',
    self_id: 'bot',
    user_id: '12345678',
    timestamp: 1000,
    segments_json: '[]',
    plain_text: '',
    reply_to_msg_id: null,
    reply_to_user_id: null,
    reply_snapshot_json: null,
    has_media: 0,
    has_link: 0,
    has_forward: 0,
    has_file: 0,
    is_bot: 0,
    recalled: 0,
    recalled_at: null,
    recalled_by: null,
    segments: [],
    ...overrides,
  }
}

describe('sanitize utilities', () => {
  it('cleans invisible, Bidi, control, and blank filler names with proper fallbacks', () => {
    expect(sanitizeDisplayName('\u200B\u3164\u2800\u202E', '\n  ', '12345678')).toBe('QQ_5678')
    expect(sanitizeDisplayName('\u202EAlice\r\nBob', 'Nick', '9999')).toBe('Alice Bob')
    expect(sanitizeDisplayName('', '  \uFEFFNickName  ', '9999')).toBe('NickName')
  })

  it('truncates by Unicode grapheme clusters without splitting compound emoji', () => {
    const emojiFamily = '👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦'
    const result = truncateGraphemes(emojiFamily, 2)
    expect(result).toBe('👨‍👩‍👧‍👦👨‍👩‍👧‍👦…')
  })

  it('normalizes full-width and invisible characters for fuzzy matching', () => {
    expect(normalizeSearchText('\u200BＰｈｏｔｏ\u3164群')).toBe('photo群')
  })

  it('escapes HTML and allows only http/https URLs', () => {
    expect(escapeHtml(`<script>alert("x&'y")</script>`)).toBe(
      '&lt;script&gt;alert(&quot;x&amp;&#39;y&quot;)&lt;/script&gt;',
    )
    expect(sanitizeHttpUrl('javascript:alert(1)')).toBeNull()
    expect(sanitizeHttpUrl('data:text/html;base64,abc')).toBeNull()
    expect(sanitizeHttpUrl('https://github.com/koishijs/koishi')).toBe(
      'https://github.com/koishijs/koishi',
    )
  })

  it('preserves semantic meaning for messages with empty plain_text', () => {
    const imgMsg = makeMsg({
      plain_text: '',
      segments: [{ type: 'image', media_ref_id: 10 }],
      media: [
        {
          id: 10,
          msg_seq: 1,
          forward_node_id: null,
          sha256: 'abc',
          idx: 0,
          link_status: 'linked',
          source_url: null,
          file_name: null,
          size_bytes: 100,
          sub_type: null,
          summary_hint: null,
          asset: {
            sha256: 'abc',
            category: 'chat',
            kind: 'image',
            mime: 'image/webp',
            local_path: 'ab/c/abc.webp',
            file_status: 'stored',
            size_bytes: 100,
            width: 800,
            height: 600,
            duration_ms: null,
            vision_summary: '报错截图显示 503',
            vision_status: 'done',
            transcript_text: null,
            asr_status: 'none',
            ocr_text: null,
            ocr_status: 'none',
            created_at: 1000,
            last_used_at: 1000,
          },
        },
      ],
    })
    expect(formatMessageSemantics(imgMsg)).toBe('[图片: 报错截图显示 503]')

    const fileMsg = makeMsg({
      segments: [{ type: 'file', file_name: '方案.pdf' }],
    })
    expect(formatMessageSemantics(fileMsg)).toBe('[文件: 方案.pdf]')

    const cardMsg = makeMsg({
      segments: [{ type: 'json', title: '开源项目推荐', url: 'https://example.com' }],
    })
    expect(formatMessageSemantics(cardMsg)).toBe('[分享: 开源项目推荐]')

    // Regression: OneBot image/video segments carry file_name (e.g. ABC123.jpg) and must NOT be hijacked as [文件]
    const imgWithFileName = makeMsg({
      plain_text: '',
      segments: [{ type: 'image', media_ref_id: 11 }],
      media: [
        {
          id: 11,
          msg_seq: 1,
          forward_node_id: null,
          sha256: 'imgsha',
          idx: 0,
          link_status: 'linked',
          source_url: null,
          file_name: 'ABC123.jpg',
          size_bytes: 100,
          sub_type: null,
          summary_hint: null,
          asset: {
            sha256: 'imgsha',
            category: 'chat',
            kind: 'image',
            mime: 'image/webp',
            local_path: 'im/gs/imgsha.webp',
            file_status: 'stored',
            size_bytes: 100,
            width: 800,
            height: 600,
            duration_ms: null,
            vision_summary: '报错截图显示 503',
            vision_status: 'done',
            transcript_text: null,
            asr_status: 'none',
            ocr_text: null,
            ocr_status: 'none',
            created_at: 1000,
            last_used_at: 1000,
          },
        },
      ],
    })
    expect(formatMessageSemantics(imgWithFileName)).toBe('[图片: 报错截图显示 503]')

    const videoWithFileName = makeMsg({
      plain_text: '',
      segments: [{ type: 'video', media_ref_id: 12 }],
      media: [
        {
          id: 12,
          msg_seq: 1,
          forward_node_id: null,
          sha256: 'vidsha',
          idx: 0,
          link_status: 'metadata_only',
          source_url: null,
          file_name: 'demo.mp4',
          size_bytes: 1000,
          sub_type: null,
          summary_hint: null,
          asset: null,
        },
      ],
    })
    expect(formatMessageSemantics(videoWithFileName)).toBe('[视频: demo.mp4]')

    expect(stripThinkBlocks('<think>secret</think>最终结论')).toBe('最终结论')
    expect(estimateTokens('中文测试 hello world')).toBeGreaterThan(5)
  })
})
