import type { Redis, RedisOptions } from 'ioredis'
import type { CacheEntry, IStorage } from './IStorage'
import { ENTRY_TYPE_FULL, ENTRY_TYPE_STREAM, isLiveEntry, parseEntry } from './IStorage'
import { requireOptional } from '../utils/optionalDeps'

export interface RedisStorageOptions {
  url?: string
  client?: Redis
  options?: RedisOptions
  keyPrefix?: string
}

const DEFAULT_KEY_PREFIX = 'llm-cacher:'
const REDIS_SCAN_COUNT = 100
const REDIS_PX_FLAG = 'PX'
const REDIS_INITIAL_CURSOR = '0'

export class RedisStorage implements IStorage {
  private client: Redis
  private readonly keyPrefix: string

  constructor(opts: RedisStorageOptions = {}) {
    if (opts.client) {
      this.client = opts.client
    } else {
      // dynamic import to keep ioredis optional
      const IORedis = requireOptional('ioredis') as typeof import('ioredis').default
      this.client = opts.url ? new IORedis(opts.url, opts.options ?? {}) : new IORedis(opts.options ?? {})
    }
    this.keyPrefix = opts.keyPrefix ?? DEFAULT_KEY_PREFIX
  }

  private prefixed(key: string): string {
    return `${this.keyPrefix}${key}`
  }

  async get(key: string): Promise<CacheEntry | null> {
    const raw = await this.client.get(this.prefixed(key))
    if (!raw) return null
    // a corrupted value is a miss, as in entries(), not an error on every lookup of that key
    const entry = parseEntry(raw)
    if (!entry) return null
    if (entry.type !== ENTRY_TYPE_FULL && entry.type !== ENTRY_TYPE_STREAM) return null
    return entry
  }

  async set(key: string, entry: CacheEntry): Promise<void> {
    const serialized = JSON.stringify(entry)
    const prefixedKey = this.prefixed(key)

    if (entry.expiresAt !== null) {
      const ttlMs = entry.expiresAt - Date.now()
      if (ttlMs <= 0) return
      await this.client.set(prefixedKey, serialized, REDIS_PX_FLAG, ttlMs)
    } else {
      await this.client.set(prefixedKey, serialized)
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.del(this.prefixed(key))
  }

  async clear(): Promise<void> {
    const pattern = `${this.keyPrefix}*`
    let cursor = REDIS_INITIAL_CURSOR
    do {
      const [next, keys] = await this.client.scan(cursor, 'MATCH', pattern, 'COUNT', REDIS_SCAN_COUNT)
      cursor = next
      if (keys.length > 0) await this.client.del(...keys)
    } while (cursor !== REDIS_INITIAL_CURSOR)
  }

  async *entries(): AsyncIterable<CacheEntry> {
    const pattern = `${this.keyPrefix}*`
    let cursor = REDIS_INITIAL_CURSOR
    do {
      const [next, keys] = await this.client.scan(cursor, 'MATCH', pattern, 'COUNT', REDIS_SCAN_COUNT)
      cursor = next
      if (keys.length === 0) continue
      const now = Date.now()
      for (const raw of await this.client.mget(...keys)) {
        const entry = raw ? parseEntry(raw) : null
        if (entry && isLiveEntry(entry, now)) yield entry
      }
    } while (cursor !== REDIS_INITIAL_CURSOR)
  }

  quit(): Promise<'OK'> {
    return this.client.quit()
  }
}
