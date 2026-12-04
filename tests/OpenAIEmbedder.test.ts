import { describe, it, expect, vi } from 'vitest'
import { OpenAIEmbedder } from '../src/embeddings/OpenAIEmbedder'

function makeClient(embedding: number[]) {
  return {
    embeddings: {
      create: vi.fn().mockResolvedValue({ data: [{ embedding }] }),
    },
  }
}

describe('OpenAIEmbedder', () => {
  it('defaults to 1536 dimensions with the small model', () => {
    const embedder = new OpenAIEmbedder({ client: makeClient([]) })
    expect(embedder.dimensions).toBe(1536)
  })

  it('uses the native dimensions of known models', () => {
    expect(new OpenAIEmbedder({ client: makeClient([]), model: 'text-embedding-3-large' }).dimensions).toBe(3072)
    expect(new OpenAIEmbedder({ client: makeClient([]), model: 'text-embedding-ada-002' }).dimensions).toBe(1536)
  })

  it('does not send dimensions to the API for a known model left at its default', async () => {
    const client = makeClient([0.1])
    await new OpenAIEmbedder({ client, model: 'text-embedding-3-large' }).embed('test')
    expect(client.embeddings.create).toHaveBeenCalledWith({ model: 'text-embedding-3-large', input: 'test' })
  })

  it('respects a custom dimensions option', () => {
    const embedder = new OpenAIEmbedder({ client: makeClient([]), dimensions: 512 })
    expect(embedder.dimensions).toBe(512)
  })

  it('returns the embedding array from the API response', async () => {
    const vec = [0.1, 0.2, 0.3]
    const client = makeClient(vec)
    const embedder = new OpenAIEmbedder({ client })
    expect(await embedder.embed('hello')).toEqual(vec)
  })

  it('forwards dimensions to the API when explicitly set', async () => {
    const client = makeClient([1, 2])
    const embedder = new OpenAIEmbedder({ client, model: 'text-embedding-3-large', dimensions: 512 })
    await embedder.embed('test')
    expect(client.embeddings.create).toHaveBeenCalledWith(
      expect.objectContaining({ dimensions: 512 }),
    )
  })

  it('does NOT forward dimensions when not explicitly set (preserves compat with ada-002)', async () => {
    const client = makeClient([1, 2])
    const embedder = new OpenAIEmbedder({ client })
    await embedder.embed('test')
    const callArg = client.embeddings.create.mock.calls[0][0] as Record<string, unknown>
    expect(callArg).not.toHaveProperty('dimensions')
  })

  it('throws when the API returns no data', async () => {
    const badClient = {
      embeddings: {
        create: vi.fn().mockResolvedValue({ data: [] }),
      },
    }
    const embedder = new OpenAIEmbedder({ client: badClient })
    await expect(embedder.embed('empty')).rejects.toThrow('no data')
  })

  it('throws a controlled error when the API response has no data property at all', async () => {
    const badClient = {
      embeddings: {
        create: vi.fn().mockResolvedValue({}),
      },
    }
    const embedder = new OpenAIEmbedder({ client: badClient })
    // Without optional chaining, response.data[0] would throw a raw TypeError
    await expect(embedder.embed('test')).rejects.toThrow('no data')
  })
})
