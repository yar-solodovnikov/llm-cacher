import { DEFAULT_EMBEDDING_DIMENSIONS } from '../constants'
import { requireOptional } from '../utils/optionalDeps'

export type IndexType = 'flat' | 'hnsw'

const INDEX_TYPE_FLAT: IndexType = 'flat'
const INDEX_TYPE_HNSW: IndexType = 'hnsw'
const DEFAULT_MAX_ELEMENTS = 100_000
const HNSW_TOP_K = 1
const HNSW_SPACE = 'cosine'
const HNSW_GROWTH_FACTOR = 2

export interface SimilarityEngineOptions {
  threshold: number
  indexType?: IndexType
  dimensions?: number
  maxElements?: number
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0, normA = 0, normB = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  return denom === 0 ? 0 : dot / denom
}

export class SimilarityEngine {
  private readonly threshold: number
  private readonly indexType: IndexType

  // Entries only match queries from the same scope (e.g. same model + generation params)
  private keyToScope = new Map<string, string | undefined>()

  // Expiry of entries added with a TTL. The storage drops them on its own; the index must too,
  // or it keeps a vector for every prompt ever cached.
  private keyToExpiry = new Map<string, number>()
  private addsSinceSweep = 0
  private sweepAfterAdds = 1

  // flat index
  private flatEntries = new Map<string, number[]>()

  // HNSW index (lazy-init on first add)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private hnswIndex: any = null
  private readonly dimensions: number
  private readonly maxElements: number
  private labelToKey = new Map<number, string>()
  private keyToLabel = new Map<string, number>()
  private nextLabel = 0
  private deletedCount = 0

  constructor(opts: SimilarityEngineOptions) {
    // a threshold outside (0, 1] (e.g. 92 for 0.92) would silently never or always match
    if (!(typeof opts.threshold === 'number' && opts.threshold > 0 && opts.threshold <= 1)) {
      throw new Error(`semantic threshold must be a cosine similarity in (0, 1], e.g. 0.92 — got ${opts.threshold}`)
    }
    this.threshold = opts.threshold
    this.indexType = opts.indexType ?? INDEX_TYPE_FLAT
    this.dimensions = opts.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS
    this.maxElements = opts.maxElements ?? DEFAULT_MAX_ELEMENTS
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private getHnsw(): any {
    if (this.hnswIndex) return this.hnswIndex
    const { HierarchicalNSW } = requireOptional('hnswlib-node') as typeof import('hnswlib-node')
    this.hnswIndex = new HierarchicalNSW(HNSW_SPACE, this.dimensions)
    this.hnswIndex.initIndex({ maxElements: this.maxElements, allowReplaceDeleted: true })
    return this.hnswIndex
  }

  // `expiresAt` (ms timestamp): the entry stops matching after it and is swept from the index
  add(key: string, embedding: number[], scope?: string, expiresAt?: number | null): void {
    if (this.indexType === INDEX_TYPE_HNSW) {
      // Evict existing entry first to avoid a dangling labelToKey pointer
      if (this.keyToLabel.has(key)) this.remove(key)
      const label = this.nextLabel++
      const replaceDeleted = this.deletedCount > 0
      const index = this.getHnsw()
      // A full index throws on addPoint — grow it instead of silently losing new entries
      if (!replaceDeleted && index.getCurrentCount() >= index.getMaxElements()) {
        index.resizeIndex(index.getMaxElements() * HNSW_GROWTH_FACTOR)
      }
      index.addPoint(embedding, label, replaceDeleted)
      if (replaceDeleted) this.deletedCount--
      this.labelToKey.set(label, key)
      this.keyToLabel.set(key, label)
    } else {
      this.flatEntries.set(key, embedding)
    }
    this.keyToScope.set(key, scope)
    if (expiresAt != null) this.keyToExpiry.set(key, expiresAt)
    else this.keyToExpiry.delete(key)

    // Sweeping after as many adds as the index held after the previous sweep keeps the cost
    // amortized O(1) per add while bounding the index to about twice its live size
    if (this.keyToExpiry.size > 0 && ++this.addsSinceSweep >= this.sweepAfterAdds) this.sweepExpired()
  }

  private isExpired(key: string, now: number): boolean {
    const expiresAt = this.keyToExpiry.get(key)
    // same boundary as the storages: an entry is live while now <= expiresAt
    return expiresAt !== undefined && now > expiresAt
  }

  private sweepExpired(): void {
    this.addsSinceSweep = 0
    const now = Date.now()
    for (const [key, expiresAt] of this.keyToExpiry) {
      if (now > expiresAt) this.remove(key)
    }
    this.sweepAfterAdds = Math.max(this.size, 1)
  }

  remove(key: string): void {
    this.keyToScope.delete(key)
    this.keyToExpiry.delete(key)
    if (this.indexType === INDEX_TYPE_HNSW) {
      const label = this.keyToLabel.get(key)
      if (label !== undefined) {
        this.getHnsw().markDelete(label)
        this.keyToLabel.delete(key)
        this.labelToKey.delete(label)
        this.deletedCount++
      }
    } else {
      this.flatEntries.delete(key)
    }
  }

  findSimilar(queryEmbedding: number[], scope?: string): string | null {
    if (this.indexType === INDEX_TYPE_HNSW) {
      return this.findHnsw(queryEmbedding, scope)
    }
    return this.findFlat(queryEmbedding, scope)
  }

  private findFlat(queryEmbedding: number[], scope: string | undefined): string | null {
    let bestKey: string | null = null
    let bestScore = -Infinity
    const now = Date.now()

    for (const [key, embedding] of this.flatEntries) {
      if (this.keyToScope.get(key) !== scope || this.isExpired(key, now)) continue
      const score = cosineSimilarity(queryEmbedding, embedding)
      if (score > bestScore) {
        bestScore = score
        bestKey = key
      }
    }

    return bestScore >= this.threshold ? bestKey : null
  }

  private findHnsw(queryEmbedding: number[], scope: string | undefined): string | null {
    if (this.keyToLabel.size === 0) return null
    const now = Date.now()
    const inScope = (label: number) => {
      const key = this.labelToKey.get(label)
      return key !== undefined && this.keyToScope.get(key) === scope && !this.isExpired(key, now)
    }
    const result = this.getHnsw().searchKnn(queryEmbedding, HNSW_TOP_K, inScope)
    if (!result.neighbors.length) return null
    const label = result.neighbors[0]
    // HNSW cosine distance = 1 - similarity
    const similarity = 1 - result.distances[0]
    if (similarity < this.threshold) return null
    return this.labelToKey.get(label) ?? null
  }

  get size(): number {
    return this.indexType === INDEX_TYPE_HNSW ? this.keyToLabel.size : this.flatEntries.size
  }
}
