import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Database from 'better-sqlite3'
import { SQLiteStorage } from '../src/storage/SQLiteStorage'
import type { CacheEntry } from '../src/storage/IStorage'

function makeEntry(key: string, overrides: Partial<CacheEntry> = {}): CacheEntry {
  return {
    key,
    type: 'full',
    value: { result: key },
    createdAt: Date.now(),
    expiresAt: null,
    ...overrides,
  }
}

describe('SQLiteStorage', () => {
  let storage: SQLiteStorage

  beforeEach(() => {
    // use in-memory SQLite for tests
    const db = new Database(':memory:')
    storage = new SQLiteStorage({ db })
  })

  afterEach(() => {
    storage.close()
  })

  it('stores and retrieves an entry', async () => {
    const entry = makeEntry('k1')
    await storage.set('k1', entry)
    expect(await storage.get('k1')).toEqual(entry)
  })

  it('returns null for missing key', async () => {
    expect(await storage.get('missing')).toBeNull()
  })

  it('returns null and removes entry after TTL expires', async () => {
    await storage.set('k1', makeEntry('k1', { expiresAt: Date.now() - 1 }))
    expect(await storage.get('k1')).toBeNull()
  })

  it('overwrites existing entry on set', async () => {
    await storage.set('k1', makeEntry('k1', { value: 'old' }))
    await storage.set('k1', makeEntry('k1', { value: 'new' }))
    expect((await storage.get('k1'))?.value).toBe('new')
  })

  it('deletes an entry', async () => {
    await storage.set('k1', makeEntry('k1'))
    await storage.delete('k1')
    expect(await storage.get('k1')).toBeNull()
  })

  it('clears all entries', async () => {
    await storage.set('a', makeEntry('a'))
    await storage.set('b', makeEntry('b'))
    await storage.clear()
    expect(await storage.get('a')).toBeNull()
    expect(await storage.get('b')).toBeNull()
  })

  it('stores stream entries with chunks', async () => {
    const entry = makeEntry('k1', {
      type: 'stream',
      chunks: [{ delta: 'hello' }, { delta: ' world' }],
    })
    await storage.set('k1', entry)
    const result = await storage.get('k1')
    expect(result?.chunks).toEqual([{ delta: 'hello' }, { delta: ' world' }])
  })

  it('throws on invalid tableName', () => {
    const db = new Database(':memory:')
    expect(() => new SQLiteStorage({ db, tableName: 'bad-table!' })).toThrow('Invalid tableName')
    db.close()
  })

  it('returns null for an entry with an invalid type (corruption guard)', async () => {
    const db = (storage as unknown as { db: import('better-sqlite3').Database }).db
    const corrupt = JSON.stringify({ key: 'k1', type: 'unknown', value: 'x', createdAt: Date.now(), expiresAt: null })
    db.prepare('INSERT INTO llm_cache (key, value, expires_at) VALUES (?, ?, NULL)').run('k1', corrupt)
    expect(await storage.get('k1')).toBeNull()
  })
})

describe('SQLiteStorage — expired rows', () => {
  let db: Database.Database
  let storage: SQLiteStorage
  const count = () => (db.prepare('SELECT COUNT(*) AS n FROM llm_cache').get() as { n: number }).n

  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 })
    db = new Database(':memory:')
    storage = new SQLiteStorage({ db })
  })

  afterEach(() => {
    vi.useRealTimers()
    storage.close()
  })

  it('prune() deletes expired rows only and returns how many', async () => {
    await storage.set('expired', makeEntry('expired', { expiresAt: 1_000_500 }))
    await storage.set('live', makeEntry('live', { expiresAt: 2_000_000 }))
    await storage.set('forever', makeEntry('forever'))
    vi.setSystemTime(1_001_000)
    expect(await storage.prune()).toBe(1)
    expect(count()).toBe(2)
    expect(await storage.prune()).toBe(0)
  })

  it('deletes expired rows during writes, at most once a minute', async () => {
    await storage.set('a', makeEntry('a', { expiresAt: 1_000_500 }))
    vi.setSystemTime(1_001_000)
    await storage.set('b', makeEntry('b')) // within a minute of the first write — no purge yet
    expect(count()).toBe(2)
    vi.setSystemTime(1_000_000 + 60_000)
    await storage.set('c', makeEntry('c'))
    expect(count()).toBe(2) // a was purged
    expect(await storage.get('b')).not.toBeNull()
  })

  it('indexes expires_at', () => {
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'llm_cache'").all() as { name: string }[]
    expect(indexes.map(i => i.name)).toContain('llm_cache_expires_at')
  })
})

describe('SQLiteStorage — corrupted values', () => {
  it('treats a value that is not valid JSON as a miss', async () => {
    const db = new Database(':memory:')
    const storage = new SQLiteStorage({ db })
    db.prepare('INSERT INTO llm_cache (key, value, expires_at) VALUES (?, ?, NULL)').run('k1', '{"key": "k1", "type": "fu')
    expect(await storage.get('k1')).toBeNull()
    storage.close()
  })
})
