import type { YttriumRepository } from '../db/repository'
import { buildStandaloneHtml } from '../render/html-export'
import { collectReportMediaDataUris, type PuppeteerReportRenderer } from '../render/puppeteer'
import type { ArtifactStore } from '../storage/artifacts'
import type {
  IridiumServiceApi,
  OneBotInternalLike,
  RenderedPage,
  ReportViewModel,
  SendImageFormat,
} from '../types'
import { uploadImagesToGroupAlbum, type AlbumUploadResult } from './onebot-album'

export interface RenderArchiveResult {
  pages: RenderedPage[]
  imagePaths: string[]
  htmlPath: string | null
  htmlContent: string | null
}

export interface DeliveryTarget {
  channelId: string
  guildId?: string | null
}

export interface ReportDispatcherDeps {
  iridium: IridiumServiceApi
  repo: YttriumRepository
  renderer: PuppeteerReportRenderer
  artifacts: ArtifactStore
}

export class ReportDispatcher {
  constructor(private readonly deps: ReportDispatcherDeps) {}

  async renderAndArchive(
    vm: ReportViewModel,
    options?: { saveHtml?: boolean; skipImage?: boolean },
  ): Promise<RenderArchiveResult> {
    const mediaMap = await collectReportMediaDataUris(vm, this.deps.iridium)

    let pages: RenderedPage[] = []
    let imagePaths: string[] = []
    if (!options?.skipImage) {
      // Strictly propagates RenderError — never falls back to plain-text walls
      pages = await this.deps.renderer.render(vm, mediaMap)
      imagePaths = await this.deps.artifacts.saveReportImages(vm.guildId, vm.id, pages)
    }

    let htmlContent: string | null = null
    let htmlPath: string | null = null
    if (options?.saveHtml) {
      htmlContent = buildStandaloneHtml(vm, mediaMap)
      htmlPath = await this.deps.artifacts.saveReportHtml(vm.guildId, vm.id, htmlContent)
    }

    this.deps.repo.updateReportArtifacts(vm.id, {
      ...(imagePaths.length > 0 ? { imagePaths } : {}),
      ...(htmlPath ? { htmlPath } : {}),
    })

    return { pages, imagePaths, htmlPath, htmlContent }
  }

  async deliverReport(params: {
    vm: ReportViewModel
    pages: RenderedPage[]
    targets: DeliveryTarget[]
    sendPages: (target: DeliveryTarget, pages: RenderedPage[]) => Promise<string[]>
    internal?: OneBotInternalLike
    album?: { guildId: string; albumId?: string; albumName?: string; imageFormat?: SendImageFormat }
  }): Promise<{ deliveredCount: number; albumResult?: AlbumUploadResult }> {
    let albumResult: AlbumUploadResult | undefined
    if (params.album && params.pages.length > 0) {
      albumResult = await uploadImagesToGroupAlbum(params.internal, {
        guildId: params.album.guildId,
        albumId: params.album.albumId,
        albumName: params.album.albumName,
        pages: params.pages,
        imageFormat: params.album.imageFormat,
      })
    }

    let deliveredCount = 0
    for (const target of params.targets) {
      const sentMsgIds = await params.sendPages(target, params.pages)
      this.deps.repo.recordDelivery({
        kind: 'report',
        refId: params.vm.id,
        sourceGuildId: params.vm.guildId,
        targetGuildId: target.guildId ?? null,
        targetChannelId: target.channelId,
        sentMsgIds,
        context: {
          reportId: params.vm.id,
          title: params.vm.title,
          dateLabel: params.vm.dateLabel,
        },
        albumId: albumResult?.albumId ?? null,
        albumUploaded: Boolean(albumResult?.ok),
      })
      deliveredCount += 1
    }

    return { deliveredCount, albumResult }
  }
}
