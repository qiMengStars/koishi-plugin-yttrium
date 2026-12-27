import fs from 'node:fs/promises'
import path from 'node:path'
import type { YttriumRepository } from '../db/repository'
import type { RenderedPage, StorageConfig } from '../types'

interface FileEntry {
  absPath: string
  relPath: string
  sizeBytes: number
  mtimeMs: number
}

function sanitizeSegment(seg: string): string {
  return seg.replace(/[^a-zA-Z0-9._-]/g, '_')
}

async function walkFiles(rootDir: string, currentDir: string, out: FileEntry[]): Promise<void> {
  let entries
  try {
    entries = await fs.readdir(currentDir, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw err
  }

  for (const entry of entries) {
    const abs = path.join(currentDir, entry.name)
    if (entry.isDirectory()) {
      await walkFiles(rootDir, abs, out)
    } else if (entry.isFile()) {
      const stat = await fs.stat(abs)
      out.push({
        absPath: abs,
        relPath: path.relative(rootDir, abs).replace(/\\/g, '/'),
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
      })
    }
  }
}

export class ArtifactStore {
  readonly artifactsDir: string
  private readonly maxBytes: number
  private readonly retentionMs: number

  constructor(artifactsDir: string, config: Pick<StorageConfig, 'maxStorageMB' | 'cacheRetentionDays'>) {
    this.artifactsDir = path.resolve(artifactsDir)
    this.maxBytes = Math.max(1, config.maxStorageMB) * 1024 * 1024
    this.retentionMs = Math.max(1, config.cacheRetentionDays) * 86_400_000
  }

  resolvePath(relPath: string): string {
    const resolved = path.resolve(this.artifactsDir, relPath)
    const relative = path.relative(this.artifactsDir, resolved)
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error(`Invalid artifact path traversal: ${relPath}`)
    }
    return resolved
  }

  async saveReportImages(guildId: string, reportId: string, pages: RenderedPage[]): Promise<string[]> {
    const relDir = path.posix.join(sanitizeSegment(guildId), sanitizeSegment(reportId))
    const absDir = this.resolvePath(relDir)
    await fs.mkdir(absDir, { recursive: true })

    const relPaths: string[] = []
    for (const page of pages) {
      const fileName = `page-${page.index}.webp`
      const relPath = path.posix.join(relDir, fileName)
      await fs.writeFile(path.join(absDir, fileName), page.webp)
      relPaths.push(relPath)
    }
    return relPaths
  }

  async saveReportHtml(guildId: string, reportId: string, html: string): Promise<string> {
    const relDir = path.posix.join(sanitizeSegment(guildId), sanitizeSegment(reportId))
    const absDir = this.resolvePath(relDir)
    await fs.mkdir(absDir, { recursive: true })

    const relPath = path.posix.join(relDir, 'report.html')
    await fs.writeFile(path.join(absDir, 'report.html'), html, 'utf8')
    return relPath
  }

  async readFile(relPath: string): Promise<Buffer | null> {
    try {
      return await fs.readFile(this.resolvePath(relPath))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
  }

  /**
   * Async LRU + age pruning of cached rendered files only.
   * Never deletes structured SQLite ledger rows (`reports`, `report_topics`, `topics_fts`).
   */
  async pruneStorage(
    repo: YttriumRepository,
    now = Date.now(),
  ): Promise<{ deletedFiles: number; freedBytes: number }> {
    const files: FileEntry[] = []
    await walkFiles(this.artifactsDir, this.artifactsDir, files)
    if (files.length === 0) return { deletedFiles: 0, freedBytes: 0 }

    const cutoffMs = now - this.retentionMs
    files.sort((a, b) => a.mtimeMs - b.mtimeMs)

    let totalBytes = files.reduce((sum, f) => sum + f.sizeBytes, 0)
    const deletedRelPaths = new Set<string>()
    let freedBytes = 0

    for (const file of files) {
      const expired = file.mtimeMs < cutoffMs
      const overQuota = totalBytes > this.maxBytes
      if (!expired && !overQuota) continue

      try {
        await fs.unlink(file.absPath)
        deletedRelPaths.add(file.relPath)
        totalBytes -= file.sizeBytes
        freedBytes += file.sizeBytes
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err
        }
      }
    }

    if (deletedRelPaths.size > 0) {
      // Clear stale artifact path pointers from affected reports
      const affectedReportIds = new Set<string>()
      for (const rel of deletedRelPaths) {
        const parts = rel.split('/')
        if (parts.length >= 2) affectedReportIds.add(parts[1])
      }
      for (const reportId of affectedReportIds) {
        const report = repo.getReport(reportId)
        if (!report) continue
        const nextHtmlPath =
          report.html_path && deletedRelPaths.has(report.html_path) ? null : report.html_path
        let nextImagePaths: string[] | null = null
        if (report.image_paths_json) {
          try {
            const parsed = JSON.parse(report.image_paths_json) as string[]
            const remaining = parsed.filter((p) => !deletedRelPaths.has(p))
            nextImagePaths = remaining.length > 0 ? remaining : null
          } catch {
            nextImagePaths = null
          }
        }
        repo.updateReportArtifacts(reportId, {
          htmlPath: nextHtmlPath,
          imagePaths: nextImagePaths,
        })
      }
    }

    return { deletedFiles: deletedRelPaths.size, freedBytes }
  }
}
