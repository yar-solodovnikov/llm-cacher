import { describe, it, expect, vi } from 'vitest'
import { CacheManager } from '../src/core/CacheManager'
import { MemoryStorage } from '../src/storage/MemoryStorage'
import type { IEmbedder } from '../src/embeddings/IEmbedder'

// mock embedder: returns predictable vectors based on text
function makeMockEmbedder(map: Record<string, number[]>): IEmbedder {
  return {
    dimensions: 3,
    embed: vi.fn(async (text: string) => {
      return map[text] ?? [0, 0, 0]
    }),
  }
}

describe('CacheManager — semantic cache', () => {
  it('returns exact match without calling embedder', async () => {
    const embedder = makeMockEmbedder({})
    const manager = new CacheManager({
      storage: new MemoryStorage(),
      semantic: { embedder, threshold: 0.9 },
    })

    await manager.set('key1', { type: 'full', value: 'response' }, 'hello')
    vi.clearAllMocks() // reset call count after set
    // get by exact key — should NOT call embedder again
    const result = await manager.get('key1')
    expect(result?.value).toBe('response')
    expect(embedder.embed).not.toHaveBeenCalled()
  })

  it('finds semantically similar entry', async () => {
    const embedder = makeMockEmbedder({
      'user: explain async/await': [1, 0, 0],
      'user: what is async/await?': [0.99, 0.1, 0],
    })
    const manager = new CacheManager({
      storage: new MemoryStorage(),
      semantic: { embedder, threshold: 0.9 },
    })

    await manager.set('key1', { type: 'full', value: 'cached response' }, 'user: explain async/await')

    // different key, similar text
    const result = await manager.get('key2', 'user: what is async/await?')
    expect(result?.value).toBe('cached response')
  })

  it('falls back to exact match only when the embedder returns null', async () => {
    const embedder: IEmbedder = { dimensions: 3, embed: vi.fn(async () => null) }
    const storage = new MemoryStorage()
    const manager = new CacheManager({ storage, semantic: { embedder, threshold: 0.9 } })

    await manager.set('key1', { type: 'full', value: 'cached' }, 'user: a very long prompt')
    expect((await storage.get('key1'))?.embedding).toBeUndefined()
    expect((await manager.get('key1'))?.value).toBe('cached')
    expect(await manager.get('key2', 'user: a very long prompt')).toBeNull()
  })

  it('returns null when similarity is below threshold', async () => {
    const embedder = makeMockEmbedder({
      'user: explain async/await': [1, 0, 0],
      'user: what is the weather?': [0, 1, 0],
    })
    const manager = new CacheManager({
      storage: new MemoryStorage(),
      semantic: { embedder, threshold: 0.9 },
    })

    await manager.set('key1', { type: 'full', value: 'cached' }, 'user: explain async/await')
    const result = await manager.get('key2', 'user: what is the weather?')
    expect(result).toBeNull()
  })

  it('removes stale embedding from similarity index when storage entry expires', async () => {
    const embedder = makeMockEmbedder({
      'user: explain async/await': [1, 0, 0],
      'user: what is async/await?': [0.99, 0.1, 0],
    })
    const manager = new CacheManager({
      storage: new MemoryStorage(),
      semantic: { embedder, threshold: 0.9 },
    })

    // store with immediate expiry
    await manager.set('key1', { type: 'full', value: 'cached' }, 'user: explain async/await')
    // @ts-expect-error — force-expire via private storage
    const entry = (manager as unknown as { storage: MemoryStorage }).storage
    await entry.set('key1', { key: 'key1', type: 'full', value: 'cached', createdAt: 0, expiresAt: 1 })

    // first call: similarity finds key1, storage returns null, embedding removed
    const miss = await manager.get('key2', 'user: what is async/await?')
    expect(miss).toBeNull()

    // @ts-expect-error — verify embedding was removed from index
    expect((manager as unknown as { similarity: { size: number } }).similarity?.size).toBe(0)
  })

  it('cleans up stale similarity entry on exact-match miss so it never shows up in future semantic searches', async () => {
    const embedder = makeMockEmbedder({
      'user: explain async/await': [1, 0, 0],
      'user: what is async/await?': [0.99, 0.1, 0],
    })
    const manager = new CacheManager({
      storage: new MemoryStorage(),
      semantic: { embedder, threshold: 0.9 },
    })

    await manager.set('key1', { type: 'full', value: 'cached' }, 'user: explain async/await')

    // Force-expire the entry by overwriting it with an already-past expiresAt
    const storage = (manager as unknown as { storage: MemoryStorage }).storage
    await storage.set('key1', { key: 'key1', type: 'full', value: 'cached', createdAt: 0, expiresAt: 1 })

    // Exact-match get on the expired key — returns null, and must remove from similarity index
    const exactMiss = await manager.get('key1', 'user: explain async/await')
    expect(exactMiss).toBeNull()
    expect((manager as unknown as { similarity: { size: number } }).similarity?.size).toBe(0)

    // Subsequent semantic search must also return null (not find the ghost entry)
    const semanticMiss = await manager.get('key2', 'user: what is async/await?')
    expect(semanticMiss).toBeNull()
  })

  it('does not use semantic when no text is provided', async () => {
    const embedder = makeMockEmbedder({})
    const manager = new CacheManager({
      storage: new MemoryStorage(),
      semantic: { embedder, threshold: 0.9 },
    })

    await manager.set('key1', { type: 'full', value: 'response' }, 'some text')
    vi.clearAllMocks() // reset call count after set
    const result = await manager.get('key2') // no text — should not call embedder
    expect(result).toBeNull()
    expect(embedder.embed).not.toHaveBeenCalled()
  })
})

// Regression: entries the storage dropped on its own stayed in the in-memory index forever
describe('CacheManager — semantic index follows the storage', () => {
  const embedder = (): IEmbedder => ({ dimensions: 2, embed: vi.fn(async (text: string) => [1, text.length]) })

  it('drops entries that MemoryStorage evicts', async () => {
    const manager = new CacheManager({ storage: new MemoryStorage({ maxSize: 2 }), semantic: { embedder: embedder() } })
    for (let i = 0; i < 10; i++) await manager.set(`k${i}`, { type: 'full', value: i }, 'x'.repeat(i + 1))
    expect((manager as unknown as { similarity: { size: number } }).similarity.size).toBe(2)
  })

  it('drops expired entries even when the storage does not report them', async () => {
    vi.useFakeTimers({ now: 0 })
    try {
      // a storage without onRemove, like Redis whose keys expire server-side
      const inner = new MemoryStorage()
      const storage = { get: inner.get.bind(inner), set: inner.set.bind(inner), delete: inner.delete.bind(inner), clear: inner.clear.bind(inner) }
      const manager = new CacheManager({ storage, ttl: 10, semantic: { embedder: embedder() } })
      for (let i = 0; i < 1_000; i++) {
        vi.setSystemTime(i)
        await manager.set(`k${i}`, { type: 'full', value: i }, 'x'.repeat(i + 1))
      }
      expect((manager as unknown as { similarity: { size: number } }).similarity.size).toBeLessThanOrEqual(2 * 11)
      inner.destroy()
    } finally {
      vi.useRealTimers()
    }
  })
})

// Regression: an embedder whose vectors don't match its declared `dimensions` silently broke
// semantic caching (HNSW threw, restore skipped every stored vector)
describe('CacheManager — embedding dimensions mismatch', () => {
  const embedder = (): IEmbedder => ({ dimensions: 3, embed: vi.fn(async () => [1, 0, 0, 0]) })

  it('warns once, keeps exact caching and skips semantic matching', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    try {
      const storage = new MemoryStorage()
      const manager = new CacheManager({ storage, semantic: { embedder: embedder(), indexType: 'hnsw' } })
      await manager.set('k1', { type: 'full', value: 'cached' }, 'user: hi')
      await manager.set('k2', { type: 'full', value: 'cached' }, 'user: hello')
      expect(await manager.get('k3', 'user: hey')).toBeNull()

      expect((await manager.get('k1'))?.value).toBe('cached')
      expect((await storage.get('k1'))?.embedding).toBeUndefined()
      expect(warn).toHaveBeenCalledOnce()
      expect(String(warn.mock.calls[0][0])).toContain('Set `dimensions: 4`')
      storage.destroy()
    } finally {
      warn.mockRestore()
    }
  })

  it("throws from get() with onStorageError: 'throw'", async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    try {
      const manager = new CacheManager({ storage: new MemoryStorage(), onStorageError: 'throw', semantic: { embedder: embedder() } })
      await expect(manager.get('k1', 'user: hi')).rejects.toThrow('4-dimension vector but declares dimensions: 3')
    } finally {
      warn.mockRestore()
    }
  })
})
