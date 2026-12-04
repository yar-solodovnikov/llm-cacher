import { describe, it, expect, vi } from 'vitest'
import { createCachedClient } from '../src/adapters/openai'

const PARAMS = { model: 'gpt-4o', messages: [{ role: 'user', content: 'hello' }] }
const RESPONSE = { id: 'chatcmpl-1', choices: [{ message: { content: 'Hi!' } }] }
const CHUNKS = [
  { choices: [{ delta: { content: 'Hi' } }] },
  { choices: [{ delta: { content: '!' } }] },
]

function makeClient(createFn: (...args: unknown[]) => unknown) {
  return {
    chat: {
      completions: {
        create: createFn,
      },
    },
  }
}

describe('createCachedClient — full responses', () => {
  it('calls the real client on first request (cache miss)', async () => {
    const create = vi.fn().mockResolvedValue(RESPONSE)
    const cached = createCachedClient(makeClient(create))
    const result = await cached.chat.completions.create(PARAMS)
    expect(create).toHaveBeenCalledOnce()
    expect(result).toEqual(RESPONSE)
  })

  it('returns cached response on second request (cache hit)', async () => {
    const create = vi.fn().mockResolvedValue(RESPONSE)
    const cached = createCachedClient(makeClient(create))
    await cached.chat.completions.create(PARAMS)
    const result = await cached.chat.completions.create(PARAMS)
    expect(create).toHaveBeenCalledOnce()
    expect(result).toEqual(RESPONSE)
  })

  it('treats key-order-swapped params as the same request', async () => {
    const create = vi.fn().mockResolvedValue(RESPONSE)
    const cached = createCachedClient(makeClient(create))
    await cached.chat.completions.create({ model: 'gpt-4o', messages: [] })
    await cached.chat.completions.create({ messages: [], model: 'gpt-4o' })
    expect(create).toHaveBeenCalledOnce()
  })

  it('calls real client again for different params', async () => {
    const create = vi.fn().mockResolvedValue(RESPONSE)
    const cached = createCachedClient(makeClient(create))
    await cached.chat.completions.create({ model: 'gpt-4o', messages: [{ role: 'user', content: 'a' }] })
    await cached.chat.completions.create({ model: 'gpt-4o', messages: [{ role: 'user', content: 'b' }] })
    expect(create).toHaveBeenCalledTimes(2)
  })
})

describe('createCachedClient — streaming', () => {
  async function* mockStream() {
    for (const chunk of CHUNKS) yield chunk
  }

  it('streams from the real client on first request', async () => {
    const create = vi.fn().mockResolvedValue(mockStream())
    const cached = createCachedClient(makeClient(create))
    const stream = await cached.chat.completions.create({ ...PARAMS, stream: true })
    const collected = []
    for await (const chunk of stream) collected.push(chunk)
    expect(create).toHaveBeenCalledOnce()
    expect(collected).toEqual(CHUNKS)
  })

  it('replays from cache on second streaming request', async () => {
    const create = vi.fn().mockResolvedValue(mockStream())
    const cached = createCachedClient(makeClient(create))

    // first pass — consume the stream fully so it gets cached
    const s1 = await cached.chat.completions.create({ ...PARAMS, stream: true })
    for await (const _ of s1) { /* consume */ }

    // second pass — should come from cache
    const s2 = await cached.chat.completions.create({ ...PARAMS, stream: true })
    const collected = []
    for await (const chunk of s2) collected.push(chunk)

    expect(create).toHaveBeenCalledOnce()
    expect(collected).toEqual(CHUNKS)
  })

  it('two non-streaming calls with the same params share one cache entry', async () => {
    const create = vi.fn().mockResolvedValue(RESPONSE)
    const cached = createCachedClient(makeClient(create))
    await cached.chat.completions.create(PARAMS)
    await cached.chat.completions.create(PARAMS)
    expect(create).toHaveBeenCalledOnce()
  })

  it('streaming call after a cached full response hits the API once more (cross-type miss)', async () => {
    async function* mockStream() { for (const c of CHUNKS) yield c }
    const create = vi.fn()
      .mockResolvedValueOnce(RESPONSE)    // first call: full
      .mockResolvedValueOnce(mockStream()) // second call: stream
    const cached = createCachedClient(makeClient(create))

    // prime full cache
    await cached.chat.completions.create(PARAMS)
    // streaming request: same key but different entry type → one more API call
    const s = await cached.chat.completions.create({ ...PARAMS, stream: true })
    for await (const _ of s) { /* consume */ }
    expect(create).toHaveBeenCalledTimes(2)

    // third call (stream) now served from cache
    const s2 = await cached.chat.completions.create({ ...PARAMS, stream: true })
    const collected = []
    for await (const chunk of s2) collected.push(chunk)
    expect(create).toHaveBeenCalledTimes(2)
    expect(collected).toEqual(CHUNKS)
  })
})

describe('createCachedClient — extractText edge cases', () => {
  it('does not throw when messages is not an array', async () => {
    const create = vi.fn().mockResolvedValue(RESPONSE)
    const cached = createCachedClient(makeClient(create))
    // Pass a non-array value for messages — extractText must not throw
    const result = await cached.chat.completions.create({
      model: 'gpt-4o',
      messages: 'not-an-array' as unknown as [],
    })
    expect(result).toEqual(RESPONSE)
  })

  it('does not throw when a message item is null', async () => {
    const create = vi.fn().mockResolvedValue(RESPONSE)
    const cached = createCachedClient(makeClient(create))
    const result = await cached.chat.completions.create({
      model: 'gpt-4o',
      messages: [null] as unknown as [],
    })
    expect(result).toEqual(RESPONSE)
  })

  it('does not throw when messages contains non-string content', async () => {
    const create = vi.fn().mockResolvedValue(RESPONSE)
    const cached = createCachedClient(makeClient(create))
    const result = await cached.chat.completions.create({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/img.png' } }] }],
    })
    expect(result).toEqual(RESPONSE)
  })
})

describe('createCachedClient — storage passthrough', () => {
  it('falls through to LLM when storage throws', async () => {
    const create = vi.fn().mockResolvedValue(RESPONSE)
    const brokenStorage = {
      get: vi.fn().mockRejectedValue(new Error('down')),
      set: vi.fn().mockRejectedValue(new Error('down')),
      delete: vi.fn(),
      clear: vi.fn(),
    }
    const cached = createCachedClient(makeClient(create), {
      storage: brokenStorage,
      onStorageError: 'passthrough',
    })
    const result = await cached.chat.completions.create(PARAMS)
    expect(result).toEqual(RESPONSE)
  })

  it('returns full response even when storage set fails with onStorageError throw (non-streaming)', async () => {
    const create = vi.fn().mockResolvedValue(RESPONSE)
    const brokenStorage = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockRejectedValue(new Error('storage down')),
      delete: vi.fn(),
      clear: vi.fn(),
    }
    const cached = createCachedClient(makeClient(create), {
      storage: brokenStorage,
      onStorageError: 'throw',
    })
    // Response must be returned even though the cache set() threw
    const result = await cached.chat.completions.create(PARAMS)
    expect(result).toEqual(RESPONSE)
  })

  it('does not propagate storage set failure to stream consumer', async () => {
    async function* mockStream() { for (const chunk of CHUNKS) yield chunk }
    const create = vi.fn().mockResolvedValue(mockStream())
    const brokenStorage = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockRejectedValue(new Error('storage down')),
      delete: vi.fn(),
      clear: vi.fn(),
    }
    const cached = createCachedClient(makeClient(create), {
      storage: brokenStorage,
      onStorageError: 'throw',
    })

    const stream = await cached.chat.completions.create({ ...PARAMS, stream: true })
    const collected: unknown[] = []
    // Direct for await — if Bug #3 regresses, the manager.set() rejection would
    // propagate through the generator and this loop would throw before we reach
    // the expect below, failing the test.
    for await (const chunk of stream) collected.push(chunk)
    expect(collected).toEqual(CHUNKS)
  })
})

describe('createCachedClient — request options', () => {
  it('forwards the second argument to the real client', async () => {
    const create = vi.fn().mockResolvedValue(RESPONSE)
    const cached = createCachedClient(makeClient(create))
    const options = { timeout: 5000 }
    await cached.chat.completions.create(PARAMS, options)
    expect(create).toHaveBeenCalledWith(PARAMS, options)
  })
})

describe('createCachedClient — storage write errors', () => {
  const failingStorage = () => ({
    get: vi.fn(async () => null),
    set: vi.fn(async () => { throw new Error('disk full') }),
    delete: vi.fn(async () => {}),
    clear: vi.fn(async () => {}),
  })

  it("returns the response and warns when a write fails with onStorageError: 'throw'", async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    try {
      const create = vi.fn().mockResolvedValue({ id: 'r1' })
      const cached = createCachedClient({ chat: { completions: { create } } }, { storage: failingStorage(), onStorageError: 'throw' })
      expect(await cached.chat.completions.create({ model: 'gpt-4o', messages: [] })).toEqual({ id: 'r1' })
      expect(warn).toHaveBeenCalledOnce()
      expect(String(warn.mock.calls[0][0])).toContain('disk full')
    } finally {
      warn.mockRestore()
    }
  })

  it('warns when caching a fully consumed stream fails', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    try {
      async function* chunks() { yield { id: 'c1' } }
      const create = vi.fn().mockImplementation(async () => chunks())
      const cached = createCachedClient({ chat: { completions: { create } } }, { storage: failingStorage(), onStorageError: 'throw' })
      const received: unknown[] = []
      for await (const chunk of await cached.chat.completions.create({ model: 'gpt-4o', messages: [], stream: true }) as AsyncIterable<unknown>) received.push(chunk)
      expect(received).toEqual([{ id: 'c1' }])
      expect(warn).toHaveBeenCalledOnce()
    } finally {
      warn.mockRestore()
    }
  })

  it("stays silent with onStorageError: 'passthrough'", async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    try {
      const create = vi.fn().mockResolvedValue({ id: 'r1' })
      const cached = createCachedClient({ chat: { completions: { create } } }, { storage: failingStorage() })
      expect(await cached.chat.completions.create({ model: 'gpt-4o', messages: [] })).toEqual({ id: 'r1' })
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})
