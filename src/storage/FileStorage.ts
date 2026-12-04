import { readFileSync, writeFileSync, renameSync, rmSync } from 'fs'
import type { CacheEntry, IStorage } from './IStorage'
import { ENTRY_TYPE_FULL, ENTRY_TYPE_STREAM, isLiveEntry } from './IStorage'
import { FILE_ENCODING } from '../constants'

export interface FileStorageOptions {
  path: string
}

type FileStore = Record<string, CacheEntry>

const TMP_SUFFIX = '.tmp'
const CORRUPT_SUFFIX = '.corrupt-'
const WARNING_CODE = 'LLM_CACHER_CORRUPT_FILE'
// Windows refuses to replace a file another process (or an antivirus scan) briefly holds open
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const RENAME_RETRIES = 5
const RENAME_RETRY_DELAY_MS = 20

let tmpCounter = 0

function removeExpired(store: FileStore, now: number): number {
  let removed = 0
  for (const [key, entry] of Object.entries(store)) {
    if (entry?.expiresAt != null && now > entry.expiresAt) {
      delete store[key]
      removed++
    }
  }
  return removed
}

function sleepSync(ms: number): void {
  // waiting on a value that never changes blocks for `ms`; the storage API is synchronous inside
  Atomics.wait(new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)), 0, 0, ms)
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code
}

function renameReplacing(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to)
      return
    } catch (err) {
      if (process.platform !== 'win32' || attempt >= RENAME_RETRIES || !RENAME_RETRY_CODES.has(errorCode(err) ?? '')) throw err
      sleepSync(RENAME_RETRY_DELAY_MS * (attempt + 1))
    }
  }
}

export class FileStorage implements IStorage {
  private readonly path: string

  constructor(options: FileStorageOptions) {
    this.path = options.path
  }

  private read(): FileStore {
    let raw: string
    try {
      raw = readFileSync(this.path, FILE_ENCODING)
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return {}
      // e.g. no permission — not the same as an empty cache, so don't overwrite the file later
      throw err
    }
    if (raw.trim() === '') return {}

    try {
      const store: unknown = JSON.parse(raw)
      if (store !== null && typeof store === 'object' && !Array.isArray(store)) return store as FileStore
    } catch {
      // fall through
    }
    this.quarantine()
    return {}
  }

  // An unreadable file is moved aside instead of being overwritten by the next write,
  // so whatever it held can still be inspected or recovered
  private quarantine(): void {
    const target = `${this.path}${CORRUPT_SUFFIX}${Date.now()}`
    renameSync(this.path, target)
    process.emitWarning(`llm-cacher: cache file ${this.path} was not valid JSON; moved it to ${target} and started an empty cache`, { code: WARNING_CODE })
  }

  // Written to a temporary file and renamed over the cache file, so a crash mid-write
  // leaves either the old or the new contents, never a truncated file.
  // The whole file is rewritten anyway, so expired entries are dropped on the way.
  private write(store: FileStore): void {
    removeExpired(store, Date.now())
    const tmp = `${this.path}.${process.pid}.${++tmpCounter}${TMP_SUFFIX}`
    try {
      writeFileSync(tmp, JSON.stringify(store), FILE_ENCODING)
      renameReplacing(tmp, this.path)
    } catch (err) {
      rmSync(tmp, { force: true })
      throw err
    }
  }

  async get(key: string): Promise<CacheEntry | null> {
    const store = this.read()
    const entry = store[key]
    if (!entry) return null

    if (entry.expiresAt !== null && Date.now() > entry.expiresAt) {
      delete store[key]
      this.write(store)
      return null
    }

    if (entry.type !== ENTRY_TYPE_FULL && entry.type !== ENTRY_TYPE_STREAM) return null

    return entry
  }

  async set(key: string, entry: CacheEntry): Promise<void> {
    const store = this.read()
    store[key] = entry
    this.write(store)
  }

  async delete(key: string): Promise<void> {
    const store = this.read()
    delete store[key]
    this.write(store)
  }

  async clear(): Promise<void> {
    this.write({})
  }

  /** Deletes every expired entry and returns how many were removed. */
  async prune(): Promise<number> {
    const store = this.read()
    const removed = removeExpired(store, Date.now())
    if (removed > 0) this.write(store)
    return removed
  }

  async *entries(): AsyncIterable<CacheEntry> {
    const now = Date.now()
    for (const entry of Object.values(this.read())) {
      if (entry != null && isLiveEntry(entry, now)) yield entry
    }
  }
}
