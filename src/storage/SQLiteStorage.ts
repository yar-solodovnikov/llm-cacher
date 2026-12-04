import type { Database } from 'better-sqlite3'
import type { CacheEntry, IStorage } from './IStorage'
import { ENTRY_TYPE_FULL, ENTRY_TYPE_STREAM, isLiveEntry, parseEntry } from './IStorage'
import { DEFAULT_SQLITE_PATH, DEFAULT_TABLE_NAME } from '../constants'
import { requireOptional } from '../utils/optionalDeps'

export interface SQLiteStorageOptions {
  path?: string
  db?: Database
  tableName?: string
}

// Expired rows are deleted during writes, at most this often
const PURGE_INTERVAL_MS = 60_000

export class SQLiteStorage implements IStorage {
  private db: Database
  private readonly table: string
  private readonly expiresIndex: string
  private lastPurge = 0

  constructor(opts: SQLiteStorageOptions = {}) {
    if (opts.db) {
      this.db = opts.db
    } else {
      const BetterSqlite3 = requireOptional('better-sqlite3') as typeof import('better-sqlite3')
      this.db = new BetterSqlite3(opts.path ?? DEFAULT_SQLITE_PATH)
    }
    const tableName = opts.tableName ?? DEFAULT_TABLE_NAME
    if (!/^\w+$/.test(tableName)) throw new Error(`Invalid tableName: "${tableName}". Use only letters, digits, and underscores.`)
    this.table = `"${tableName}"` // quoted identifier — safe in SQL even if validation is bypassed
    this.expiresIndex = `"${tableName}_expires_at"`
    this.init()
  }

  private init(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ${this.table} (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        expires_at INTEGER
      )
    `)
    // lets prune() find expired rows without scanning the table
    this.db.exec(`CREATE INDEX IF NOT EXISTS ${this.expiresIndex} ON ${this.table} (expires_at)`)
  }

  async get(key: string): Promise<CacheEntry | null> {
    const row = this.db
      .prepare(`SELECT value, expires_at FROM ${this.table} WHERE key = ?`)
      .get(key) as { value: string; expires_at: number | null } | undefined

    if (!row) return null

    if (row.expires_at !== null && Date.now() > row.expires_at) {
      this.db.prepare(`DELETE FROM ${this.table} WHERE key = ?`).run(key)
      return null
    }

    // a corrupted value is a miss, as in entries(), not an error on every lookup of that key
    const entry = parseEntry(row.value)
    if (!entry) return null
    if (entry.type !== ENTRY_TYPE_FULL && entry.type !== ENTRY_TYPE_STREAM) return null
    return entry
  }

  async set(key: string, entry: CacheEntry): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO ${this.table} (key, value, expires_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`,
      )
      .run(key, JSON.stringify(entry), entry.expiresAt)

    // Expired rows are otherwise only removed when their own key is read again
    const now = Date.now()
    if (now - this.lastPurge >= PURGE_INTERVAL_MS) {
      this.lastPurge = now
      this.deleteExpired(now)
    }
  }

  /** Deletes every expired entry and returns how many were removed. */
  async prune(): Promise<number> {
    return this.deleteExpired(Date.now())
  }

  private deleteExpired(now: number): number {
    // same boundary as get(): an entry is live while now <= expires_at
    return this.db.prepare(`DELETE FROM ${this.table} WHERE expires_at IS NOT NULL AND expires_at < ?`).run(now).changes
  }

  async delete(key: string): Promise<void> {
    this.db.prepare(`DELETE FROM ${this.table} WHERE key = ?`).run(key)
  }

  async clear(): Promise<void> {
    this.db.prepare(`DELETE FROM ${this.table}`).run()
  }

  async *entries(): AsyncIterable<CacheEntry> {
    const now = Date.now()
    // .all() rather than .iterate(): the connection must stay free while the consumer awaits
    const rows = this.db
      .prepare(`SELECT value FROM ${this.table} WHERE expires_at IS NULL OR expires_at >= ?`)
      .all(now) as { value: string }[]
    for (const row of rows) {
      const entry = parseEntry(row.value)
      if (entry && isLiveEntry(entry, now)) yield entry
    }
  }

  close(): void {
    this.db.close()
  }
}
