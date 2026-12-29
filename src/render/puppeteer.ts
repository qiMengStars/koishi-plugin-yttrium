import type {
  IridiumServiceApi,
  MediaDataUriMap,
  PuppeteerServiceLike,
  RenderConfig,
  RenderedPage,
  ReportViewModel,
  SearchCardViewModel,
} from '../types'
import { buildMeasureDocumentHtml, buildPageHtml, planTopicPages } from './template'
import { buildSearchMeasureDocumentHtml, buildSearchPageHtml } from './search-card'

export class RenderError extends Error {
  constructor(message: string, public readonly causeError?: unknown) {
    super(message)
    this.name = 'RenderError'
  }
}

/**
 * Single-concurrency FIFO queue keeping Chromium memory & CPU spikes bounded.
 */
export class SerialRenderQueue {
  private chain: Promise<void> = Promise.resolve()

  enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task)
    this.chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}

function bufferToDataUri(buf: Buffer, mime?: string | null): string {
  const resolved = mime && mime.startsWith('image/') ? mime : 'image/webp'
  return `data:${resolved};base64,${buf.toString('base64')}`
}

export async function collectReportMediaDataUris(
  vm: ReportViewModel,
  iridium: IridiumServiceApi,
): Promise<MediaDataUriMap> {
  const shaSet = new Map<string, string | null>()
  if (vm.guildAvatarSha256) shaSet.set(vm.guildAvatarSha256, null)
  for (const sp of vm.stats.topSpeakers) {
    if (sp.avatarSha256) shaSet.set(sp.avatarSha256, null)
  }
  for (const ava of Object.values(vm.speakerAvatars ?? {})) {
    if (ava) shaSet.set(ava, null)
  }
  for (const topic of vm.topics) {
    for (const m of topic.media) {
      shaSet.set(m.sha256, m.mime)
    }
    for (const p of topic.participants ?? []) {
      if (p.avatarSha256) shaSet.set(p.avatarSha256, null)
    }
    for (const g of topic.quotes) {
      for (const l of g.lines) {
        if (l.avatarSha256) shaSet.set(l.avatarSha256, null)
      }
    }
  }
  for (const misc of vm.misc) {
    if (misc.avatarSha256) shaSet.set(misc.avatarSha256, null)
  }

  const map: MediaDataUriMap = {}
  for (const [sha, hintMime] of shaSet.entries()) {
    try {
      const buf = await iridium.readMediaBuffer(sha)
      if (!buf || buf.length === 0) continue
      const mime = hintMime ?? iridium.getMediaAsset(sha)?.mime ?? 'image/webp'
      map[sha] = bufferToDataUri(buf, mime)
    } catch {
      // Skip unreadable cached media; card layout falls back cleanly without breaking render
    }
  }
  return map
}

export async function collectSearchMediaDataUris(
  vm: SearchCardViewModel,
  iridium: IridiumServiceApi,
): Promise<MediaDataUriMap> {
  const shas = new Set<string>()
  for (const item of vm.items) {
    if (item.avatarSha256) shas.add(item.avatarSha256)
    for (const sha of item.mediaSha256s) shas.add(sha)
  }

  const map: MediaDataUriMap = {}
  for (const sha of shas) {
    try {
      const buf = await iridium.readMediaBuffer(sha)
      if (!buf || buf.length === 0) continue
      const mime = iridium.getMediaAsset(sha)?.mime ?? 'image/webp'
      map[sha] = bufferToDataUri(buf, mime)
    } catch {
      // Skip unreadable cached media cleanly
    }
  }
  return map
}

export class PuppeteerReportRenderer {
  private readonly queue = new SerialRenderQueue()

  constructor(
    private readonly getPuppeteer: () => PuppeteerServiceLike | undefined,
    private readonly config: RenderConfig,
  ) {}

  async render(vm: ReportViewModel, mediaMap: MediaDataUriMap = {}): Promise<RenderedPage[]> {
    return this.queue.enqueue(async () => {
      const puppeteer = this.getPuppeteer()
      if (!puppeteer) {
        throw new RenderError('Puppeteer service is unavailable; refusing plain-text fallback')
      }

      const page = await puppeteer.page().catch((err) => {
        throw new RenderError('Failed to open Puppeteer page', err)
      })

      try {
        await page.setViewport({
          width: this.config.viewportWidth,
          height: 900,
          deviceScaleFactor: this.config.deviceScaleFactor,
        })

        // Step 1: Measure real DOM heights offline to split strictly between whole cards
        const measureHtml = buildMeasureDocumentHtml(vm, mediaMap, this.config.viewportWidth)
        await page.setContent(measureHtml, {
          waitUntil: 'load',
          timeout: this.config.renderTimeoutMs,
        })

        const measured = await page.evaluate(() => {
          const masthead = document.querySelector('[data-role="masthead"]')
          const cont = document.querySelector('[data-role="cont-header"]')
          const cards = Array.from(document.querySelectorAll('[data-role="card"]'))
          const footer = document.querySelector('footer')
          const rectH = (el: Element | null) =>
            el ? Math.ceil(el.getBoundingClientRect().height + 12) : 0
          return {
            mastheadHeight: rectH(masthead) + rectH(footer) + 36,
            contHeaderHeight: rectH(cont) + rectH(footer) + 36,
            cardHeights: cards.map((c) => rectH(c)),
          }
        })

        const pageGroups = planTopicPages(
          measured.cardHeights,
          measured.mastheadHeight,
          measured.contHeaderHeight,
          this.config.maxPageHeight,
        )

        // Step 2: Render each paginated slice into both PNG (QQ/album) and WebP (local cache)
        const results: RenderedPage[] = []
        for (let i = 0; i < pageGroups.length; i += 1) {
          const html = buildPageHtml(vm, mediaMap, pageGroups[i], i + 1, pageGroups.length, this.config.viewportWidth)
          await page.setContent(html, {
            waitUntil: 'load',
            timeout: this.config.renderTimeoutMs,
          })

          const height = await page.evaluate(() => {
            const root = document.querySelector('.page-canvas')
            return Math.max(200, Math.ceil(root ? root.getBoundingClientRect().height : document.body.scrollHeight))
          })

          await page.setViewport({
            width: this.config.viewportWidth,
            height,
            deviceScaleFactor: this.config.deviceScaleFactor,
          })

          const wantPng = (this.config.imageFormat ?? 'webp') === 'png'
          const webpRaw = await page.screenshot({
            type: 'webp',
            quality: this.config.webpQuality,
            fullPage: true,
          })
          const pngRaw = wantPng
            ? await page.screenshot({ type: 'png', fullPage: true })
            : null

          results.push({
            index: i + 1,
            total: pageGroups.length,
            width: this.config.viewportWidth,
            height,
            png: pngRaw ? Buffer.from(pngRaw) : Buffer.alloc(0),
            webp: Buffer.from(webpRaw),
          })
        }

        return results
      } catch (err) {
        if (err instanceof RenderError) throw err
        throw new RenderError(
          `Failed to render report ${vm.id}: ${err instanceof Error ? err.message : String(err)}`,
          err,
        )
      } finally {
        await page.close().catch(() => undefined)
      }
    })
  }

  async renderSearchCard(vm: SearchCardViewModel, mediaMap: MediaDataUriMap = {}): Promise<RenderedPage[]> {
    return this.queue.enqueue(async () => {
      const puppeteer = this.getPuppeteer()
      if (!puppeteer) {
        throw new RenderError('Puppeteer service is unavailable; refusing plain-text fallback')
      }

      const page = await puppeteer.page().catch((err) => {
        throw new RenderError('Failed to open Puppeteer page', err)
      })

      try {
        await page.setViewport({
          width: this.config.viewportWidth,
          height: 900,
          deviceScaleFactor: this.config.deviceScaleFactor,
        })

        const measureHtml = buildSearchMeasureDocumentHtml(vm, mediaMap, this.config.viewportWidth)
        await page.setContent(measureHtml, {
          waitUntil: 'load',
          timeout: this.config.renderTimeoutMs,
        })

        const measured = await page.evaluate(() => {
          const masthead = document.querySelector('[data-role="masthead"]')
          const cont = document.querySelector('[data-role="cont-header"]')
          const cards = Array.from(document.querySelectorAll('[data-role="card"]'))
          const footer = document.querySelector('footer')
          const rectH = (el: Element | null) =>
            el ? Math.ceil(el.getBoundingClientRect().height + 10) : 0
          return {
            mastheadHeight: rectH(masthead) + rectH(footer) + 32,
            contHeaderHeight: rectH(cont) + rectH(footer) + 32,
            cardHeights: cards.map((c) => rectH(c)),
          }
        })

        const pageGroups = planTopicPages(
          measured.cardHeights,
          measured.mastheadHeight,
          measured.contHeaderHeight,
          this.config.maxPageHeight,
        )

        const results: RenderedPage[] = []
        for (let i = 0; i < pageGroups.length; i += 1) {
          const html = buildSearchPageHtml(vm, mediaMap, pageGroups[i], i + 1, pageGroups.length, this.config.viewportWidth)
          await page.setContent(html, {
            waitUntil: 'load',
            timeout: this.config.renderTimeoutMs,
          })

          const height = await page.evaluate(() => {
            const root = document.querySelector('.page-canvas')
            return Math.max(200, Math.ceil(root ? root.getBoundingClientRect().height : document.body.scrollHeight))
          })

          await page.setViewport({
            width: this.config.viewportWidth,
            height,
            deviceScaleFactor: this.config.deviceScaleFactor,
          })

          const wantPng = (this.config.imageFormat ?? 'webp') === 'png'
          const webpRaw = await page.screenshot({
            type: 'webp',
            quality: this.config.webpQuality,
            fullPage: true,
          })
          const pngRaw = wantPng
            ? await page.screenshot({ type: 'png', fullPage: true })
            : null

          results.push({
            index: i + 1,
            total: pageGroups.length,
            width: this.config.viewportWidth,
            height,
            png: pngRaw ? Buffer.from(pngRaw) : Buffer.alloc(0),
            webp: Buffer.from(webpRaw),
          })
        }

        return results
      } catch (err) {
        if (err instanceof RenderError) throw err
        throw new RenderError(
          `Failed to render search card ${vm.id}: ${err instanceof Error ? err.message : String(err)}`,
          err,
        )
      } finally {
        await page.close().catch(() => undefined)
      }
    })
  }
}
