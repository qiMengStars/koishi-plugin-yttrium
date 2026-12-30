import type { OneBotInternalLike, RenderedPage, SendImageFormat } from '../types'
import { normalizeSearchText } from '../utils/sanitize'

export interface AlbumUploadResult {
  ok: boolean
  albumId?: string
  albumName?: string
  uploadedCount?: number
  reason?: 'unsupported' | 'album_not_found' | 'upload_failed'
  message?: string
}

interface RawAlbumEntry {
  album_id?: string
  id?: string
  album_name?: string
  name?: string
}

function unwrapOneBotData(res: unknown): unknown {
  if (!res || typeof res !== 'object') return res
  const obj = res as Record<string, unknown>
  if (typeof obj.retcode === 'number' && obj.retcode !== 0) {
    throw new Error(`OneBot API error (${obj.retcode}): ${String(obj.message ?? obj.wording ?? 'unknown')}`)
  }
  return 'data' in obj ? obj.data : res
}

function extractAlbumList(data: unknown): RawAlbumEntry[] {
  if (Array.isArray(data)) return data as RawAlbumEntry[]
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>
    if (Array.isArray(obj.album_list)) return obj.album_list as RawAlbumEntry[]
    if (Array.isArray(obj.albums)) return obj.albums as RawAlbumEntry[]
  }
  return []
}

async function fetchAlbumList(internal: OneBotInternalLike, groupId: string): Promise<RawAlbumEntry[]> {
  const req = internal._request
  if (typeof req !== 'function') {
    throw new Error('OneBot internal._request is unavailable')
  }

  const params = { group_id: Number.isFinite(Number(groupId)) ? Number(groupId) : groupId }
  try {
    const res = await req.call(internal, 'get_group_album_list', params)
    return extractAlbumList(unwrapOneBotData(res))
  } catch {
    const res = await req.call(internal, 'get_qun_album_list', params)
    return extractAlbumList(unwrapOneBotData(res))
  }
}

function isUnsupportedBatchActionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /1404|not found|unsupported|unknown action|not exist/i.test(msg)
}

function encodePageBase64(page: RenderedPage, imageFormat?: SendImageFormat): string {
  const usePng = imageFormat === 'png' || (page.webp.length === 0 && page.png.length > 0)
  const buf = usePng ? page.png : page.webp
  return `base64://${buf.toString('base64')}`
}

async function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return
  await new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Uploads rendered pages into an EXISTING group album via base64:// so it
 * works cleanly across Docker/host container boundaries (SnowLuma does not
 * support create_group_album / create_qun_album — returns 1404).
 * When 2+ pages are uploaded, prefers batch `upload_images_to_qun_album`
 * and gracefully falls back to sequential `upload_image_to_qun_album` if the
 * adapter does not expose the batch extension.
 */
export async function uploadImagesToGroupAlbum(
  internal: OneBotInternalLike | undefined,
  options: {
    guildId: string
    albumId?: string
    albumName?: string
    pages: RenderedPage[]
    imageFormat?: SendImageFormat
    paceDelayMs?: number
  },
): Promise<AlbumUploadResult> {
  if (!internal || typeof internal._request !== 'function') {
    return {
      ok: false,
      reason: 'unsupported',
      message: '当前适配器不支持 OneBot 群相册扩展接口',
    }
  }
  if (options.pages.length === 0) {
    return { ok: true, albumId: options.albumId, albumName: options.albumName, uploadedCount: 0 }
  }

  let albums: RawAlbumEntry[]
  try {
    albums = await fetchAlbumList(internal, options.guildId)
  } catch (err) {
    return {
      ok: false,
      reason: 'unsupported',
      message: `读取群相册列表失败：${err instanceof Error ? err.message : String(err)}`,
    }
  }

  const wantId = options.albumId?.trim()
  const wantName = options.albumName ? normalizeSearchText(options.albumName) : ''

  const matched = albums.find((a) => {
    const id = String(a.album_id ?? a.id ?? '').trim()
    const name = normalizeSearchText(String(a.album_name ?? a.name ?? ''))
    if (wantId && id === wantId) return true
    if (wantName && name === wantName) return true
    return false
  })

  if (!matched) {
    const label = wantName || wantId || '(未指定)'
    return {
      ok: false,
      reason: 'album_not_found',
      message: `群 ${options.guildId} 中未找到已有相册「${label}」。SnowLuma 不支持自动创建相册，请管理员先手动创建相册后再重试。`,
    }
  }

  const albumId = String(matched.album_id ?? matched.id ?? '').trim()
  const albumName = String(matched.album_name ?? matched.name ?? albumId)
  const groupIdParam = Number.isFinite(Number(options.guildId)) ? Number(options.guildId) : options.guildId
  const paceDelayMs = options.paceDelayMs ?? 1000
  const files = options.pages.map((page) => encodePageBase64(page, options.imageFormat))

  if (files.length >= 2) {
    try {
      const res = await internal._request('upload_images_to_qun_album', {
        group_id: groupIdParam,
        album_id: albumId,
        album_name: albumName,
        files,
      })
      unwrapOneBotData(res)
      return { ok: true, albumId, albumName, uploadedCount: files.length }
    } catch (err) {
      if (!isUnsupportedBatchActionError(err)) {
        return {
          ok: false,
          albumId,
          albumName,
          uploadedCount: 0,
          reason: 'upload_failed',
          message: `批量上传群相册「${albumName}」失败：${err instanceof Error ? err.message : String(err)}`,
        }
      }
      // Adapter does not expose batch action; fall back to paced sequential uploads
    }
  }

  let uploadedCount = 0
  try {
    for (let i = 0; i < files.length; i += 1) {
      if (i > 0) await sleepMs(paceDelayMs)
      const res = await internal._request('upload_image_to_qun_album', {
        group_id: groupIdParam,
        album_id: albumId,
        album_name: albumName,
        file: files[i],
      })
      unwrapOneBotData(res)
      uploadedCount += 1
    }
  } catch (err) {
    return {
      ok: false,
      albumId,
      albumName,
      uploadedCount,
      reason: 'upload_failed',
      message: `上传群相册「${albumName}」失败（已上传 ${uploadedCount}/${options.pages.length}）：${err instanceof Error ? err.message : String(err)}`,
    }
  }

  return { ok: true, albumId, albumName, uploadedCount }
}
