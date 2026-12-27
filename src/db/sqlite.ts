import fs from 'node:fs'
import path from 'node:path'
import { getDynamicRequire } from '../utils/runtime'

export type SqliteDriverName = 'better-sqlite3' | 'node:sqlite'

export interface SqliteRunResult {
  changes: number
  lastInsertRowid: number
}

export interface SqliteStatement {
  run(...params: unknown[]): SqliteRunResult
  get<T = Record<string, unknown>>(...params: unknown[]): T | undefined
  all<T = Record<string, unknown>>(...params: unknown[]): T[]
}

interface RawStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint }
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

interface RawDatabase {
  prepare(sql: string): RawStatement
  exec(sql: string): unknown
  pragma?: (pragmaStr: string) => unknown
  backup?: (destPath: string) => Promise<unknown>
  close(): void
}

type DatabaseConstructor = new (dbPath: string) => RawDatabase

function normalizeParam(value: unknown): unknown {
  if (value === undefined) return null
  if (typeof value === 'boolean') return value ? 1 : 0
  return value
}

function normalizeParams(params: unknown[]): unknown[] {
  if (params.length === 0) return params
  return params.map(normalizeParam)
}

function cloneRow<T>(row: unknown): T | undefined {
  if (row === undefined || row === null) return undefined
  if (typeof row === 'object') {
    return { ...(row as Record<string, unknown>) } as T
  }
  return row as T
}

function tryChmod0600(filePath: string): void {
  if (process.platform === 'win32') return
  try {
    fs.chmodSync(filePath, 0o600)
  } catch {
    // Ignore permission errors on filesystems without POSIX chmod
  }
}

function openRawDatabase(dbPath: string): { raw: RawDatabase; driverName: SqliteDriverName } {
  const req = getDynamicRequire()
  let betterError: unknown

  try {
    const mod = req('better-sqlite3') as DatabaseConstructor | { default?: DatabaseConstructor }
    const BetterSqlite3 = typeof mod === 'function' ? mod : mod.default
    if (typeof BetterSqlite3 === 'function') {
      return { raw: new BetterSqlite3(dbPath), driverName: 'better-sqlite3' }
    }
    betterError = new Error('better-sqlite3 module did not export a constructor')
  } catch (err) {
    betterError = err
  }

  try {
    // Dynamic require avoids static top-level import so bundles load on Node 20
    const mod = req('node:sqlite') as { DatabaseSync?: DatabaseConstructor }
    if (typeof mod?.DatabaseSync === 'function') {
      return { raw: new mod.DatabaseSync(dbPath), driverName: 'node:sqlite' }
    }
    throw new Error('node:sqlite does not expose DatabaseSync')
  } catch (nodeSqliteError) {
    throw new AggregateError(
      [betterError, nodeSqliteError],
      'Failed to load SQLite driver (tried better-sqlite3 and node:sqlite)',
    )
  }
}

export class SqliteDatabase {
  readonly driverName: SqliteDriverName
  readonly dbPath: string
  private readonly raw: RawDatabase
  private readonly stmtCache = new Map<string, RawStatement>()
  private closed = false
  private txDepth = 0

  constructor(dbPath: string) {
    this.dbPath = dbPath
    const isMemory = dbPath === ':memory:'
    if (!isMemory) {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    }

    const opened = openRawDatabase(dbPath)
    this.raw = opened.raw
    this.driverName = opened.driverName

    // auto_vacuum must be configured before journal_mode=WAL initializes page 1
    this.pragma('auto_vacuum = INCREMENTAL')
    if (!isMemory) {
      this.pragma('journal_mode = WAL')
    }
    this.pragma('synchronous = NORMAL')
    this.pragma('cache_size = -16000')
    this.pragma('busy_timeout = 5000')
    this.pragma('foreign_keys = ON')

    if (!isMemory) {
      tryChmod0600(dbPath)
    }
  }

  private getOrPrepare(sql: string): RawStatement {
    let cached = this.stmtCache.get(sql)
    if (!cached) {
      cached = this.raw.prepare(sql)
      if (this.stmtCache.size >= 256) {
        const oldestKey = this.stmtCache.keys().next().value
        if (oldestKey !== undefined) {
          this.stmtCache.delete(oldestKey)
        }
      }
      this.stmtCache.set(sql, cached)
    }
    return cached
  }

  prepare(sql: string): SqliteStatement {
    const stmt = this.getOrPrepare(sql)
    return {
      run: (...params: unknown[]): SqliteRunResult => {
        const res = stmt.run(...normalizeParams(params))
        return {
          changes: Number(res.changes),
          lastInsertRowid: Number(res.lastInsertRowid),
        }
      },
      get: <T = Record<string, unknown>>(...params: unknown[]): T | undefined => {
        return cloneRow<T>(stmt.get(...normalizeParams(params)))
      },
      all: <T = Record<string, unknown>>(...params: unknown[]): T[] => {
        return stmt.all(...normalizeParams(params)).map((row) => cloneRow<T>(row) as T)
      },
    }
  }

  exec(sql: string): void {
    this.raw.exec(sql)
  }

  pragma(pragmaStr: string): unknown {
    if (typeof this.raw.pragma === 'function') {
      const res = this.raw.pragma(pragmaStr)
      return Array.isArray(res) ? res : res === undefined ? [] : [res]
    }
    const stmt = this.raw.prepare(`PRAGMA ${pragmaStr}`)
    try {
      return stmt.all()
    } catch {
      this.raw.exec(`PRAGMA ${pragmaStr}`)
      return []
    }
  }

  transaction<T extends (...args: never[]) => unknown>(fn: T): T {
    const wrapped = (...args: Parameters<T>): ReturnType<T> => {
      const depth = this.txDepth
      const savepoint = depth === 0 ? null : `sp_${depth}`
      this.txDepth += 1
      try {
        this.raw.exec(savepoint ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE')
        const result = fn(...args) as ReturnType<T>
        this.raw.exec(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT')
        return result
      } catch (err) {
        try {
          this.raw.exec(
            savepoint ? `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}` : 'ROLLBACK',
          )
        } catch {
          // Ignore rollback failure when connection is already invalidated
        }
        throw err
      } finally {
        this.txDepth -= 1
      }
    }
    return wrapped as T
  }

  checkpoint(mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' = 'PASSIVE'): void {
    if (this.closed || this.dbPath === ':memory:') return
    this.pragma(`wal_checkpoint(${mode})`)
  }

  incrementalVacuum(pages = 200): void {
    if (this.closed) return
    const safePages = Math.max(0, Math.trunc(pages))
    this.exec(safePages > 0 ? `PRAGMA incremental_vacuum(${safePages})` : 'PRAGMA incremental_vacuum')
  }

  async backup(destPath: string): Promise<void> {
    if (this.closed) throw new Error('Cannot backup a closed database')
    fs.mkdirSync(path.dirname(destPath), { recursive: true })
    if (typeof this.raw.backup === 'function') {
      await this.raw.backup(destPath)
      tryChmod0600(destPath)
      return
    }
    if (fs.existsSync(destPath)) {
      fs.unlinkSync(destPath)
    }
    const escaped = destPath.replace(/'/g, "''")
    this.raw.exec(`VACUUM INTO '${escaped}'`)
    tryChmod0600(destPath)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.stmtCache.clear()
    try {
      if (this.dbPath !== ':memory:') {
        this.pragma('wal_checkpoint(TRUNCATE)')
      }
    } catch {
      // Best-effort checkpoint during shutdown
    }
    this.raw.close()
  }
}
