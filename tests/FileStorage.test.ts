import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, unlinkSync, writeFileSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { FileStorage } from '../src/storage/FileStorage'
import type { CacheEntry } from '../src/storage/IStorage'

const TEST_PATH = './test-cache.json'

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

describe('FileStorage', () => {
  let storage: FileStorage

  beforeEach(() => {
    storage = new FileStorage({ path: TEST_PATH })
  })

  afterEach(() => {
    if (existsSync(TEST_PATH)) unlinkSync(TEST_PATH)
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
    // expired entry should be cleaned from file
    expect(await storage.get('k1')).toBeNull()
  })

  it('overwrites existing entry on set', async () => {
    await storage.set('k1', makeEntry('k1', { value: 'old' }))
    await storage.set('k1', makeEntry('k1', { value: 'new' }))
    const entry = await storage.get('k1')
    expect(entry?.value).toBe('new')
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

  it('persists data between instances', async () => {
    await storage.set('k1', makeEntry('k1', { value: 'persisted' }))
    const storage2 = new FileStorage({ path: TEST_PATH })
    expect((await storage2.get('k1'))?.value).toBe('persisted')
  })

  it('stores and retrieves a stream entry with chunks', async () => {
    const entry = makeEntry('k1', {
      type: 'stream',
      chunks: [{ delta: 'Hello' }, { delta: ' world' }],
    })
    await storage.set('k1', entry)
    const result = await storage.get('k1')
    expect(result?.type).toBe('stream')
    expect(result?.chunks).toEqual([{ delta: 'Hello' }, { delta: ' world' }])
  })

  it('returns null for an entry with an invalid type (corruption guard)', async () => {
    const corrupt = { key: 'k1', type: 'unknown', value: 'x', createdAt: Date.now(), expiresAt: null }
    writeFileSync(TEST_PATH, JSON.stringify({ k1: corrupt }), 'utf8')
    expect(await storage.get('k1')).toBeNull()
  })

})

describe('FileStorage — file safety', () => {
  let dir: string
  let path: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'llm-cacher-'))
    path = join(dir, 'cache.json')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  })

  it('moves a file with invalid JSON aside instead of overwriting it', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    writeFileSync(path, '{"k1": {"key": "k1", "type": "fu', 'utf8')
    const storage = new FileStorage({ path })

    expect(await storage.get('k1')).toBeNull()
    await storage.set('k2', makeEntry('k2'))

    const corrupt = readdirSync(dir).filter(name => name.startsWith('cache.json.corrupt-'))
    expect(corrupt).toHaveLength(1)
    expect(readFileSync(join(dir, corrupt[0]), 'utf8')).toBe('{"k1": {"key": "k1", "type": "fu')
    expect(warn).toHaveBeenCalledOnce()
    expect((await storage.get('k2'))?.key).toBe('k2')
  })

  it('treats a file that is not a JSON object as corrupt', async () => {
    vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    writeFileSync(path, '[1, 2]', 'utf8')
    expect(await new FileStorage({ path }).get('k1')).toBeNull()
    expect(readdirSync(dir).some(name => name.startsWith('cache.json.corrupt-'))).toBe(true)
  })

  it('treats an empty file as an empty cache', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    writeFileSync(path, '', 'utf8')
    const storage = new FileStorage({ path })
    expect(await storage.get('k1')).toBeNull()
    expect(warn).not.toHaveBeenCalled()
    expect(readdirSync(dir)).toEqual(['cache.json'])
  })

  it('leaves no temporary files behind', async () => {
    const storage = new FileStorage({ path })
    await storage.set('k1', makeEntry('k1'))
    await storage.set('k2', makeEntry('k2'))
    await storage.delete('k1')
    expect(readdirSync(dir)).toEqual(['cache.json'])
  })

  it('removes the temporary file when a write fails', async () => {
    // a directory in place of the cache file makes the final rename fail after the temp file is written
    const blocked = join(dir, 'blocked.json')
    mkdirSync(blocked)
    await expect(new FileStorage({ path: blocked }).set('k1', makeEntry('k1'))).rejects.toThrow()
    expect(readdirSync(dir)).toEqual(['blocked.json'])
  })

  it('rethrows read errors other than a missing file instead of treating them as an empty cache', async () => {
    // reading a directory fails with EISDIR — the file must not be replaced by an empty cache
    const blocked = join(dir, 'blocked.json')
    mkdirSync(blocked)
    await expect(new FileStorage({ path: blocked }).get('k1')).rejects.toThrow()
  })
})

describe('FileStorage — expired entries', () => {
  let dir: string
  let path: string
  const stored = () => Object.keys(JSON.parse(readFileSync(path, 'utf8')) as object).sort()

  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 })
    dir = mkdtempSync(join(tmpdir(), 'llm-cacher-'))
    path = join(dir, 'cache.json')
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  })

  it('drops expired entries whenever the file is written', async () => {
    const storage = new FileStorage({ path })
    await storage.set('expired', makeEntry('expired', { expiresAt: 1_000_500 }))
    await storage.set('forever', makeEntry('forever'))
    vi.setSystemTime(1_001_000)
    await storage.set('new', makeEntry('new'))
    expect(stored()).toEqual(['forever', 'new'])
  })

  it('prune() deletes expired entries and returns how many', async () => {
    const storage = new FileStorage({ path })
    await storage.set('expired', makeEntry('expired', { expiresAt: 1_000_500 }))
    await storage.set('live', makeEntry('live', { expiresAt: 2_000_000 }))
    vi.setSystemTime(1_001_000)
    expect(await storage.prune()).toBe(1)
    expect(stored()).toEqual(['live'])
    expect(await storage.prune()).toBe(0)
  })
})
