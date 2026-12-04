# llm-cacher

[![npm version](https://img.shields.io/npm/v/llm-cacher.svg)](https://www.npmjs.com/package/llm-cacher)
[![npm downloads](https://img.shields.io/npm/dm/llm-cacher.svg)](https://www.npmjs.com/package/llm-cacher)
[![license](https://img.shields.io/npm/l/llm-cacher.svg)](https://github.com/yar-solodovnikov/llm-cacher/blob/main/LICENSE)
[![CI](https://github.com/yar-solodovnikov/llm-cacher/actions/workflows/ci.yml/badge.svg)](https://github.com/yar-solodovnikov/llm-cacher/actions/workflows/ci.yml)

Cache LLM responses with **exact** and **semantic** matching. Works with OpenAI, Anthropic, Gemini, Mistral, and any SDK that follows a similar API shape. Supports in-memory, file, Redis, SQLite, and DynamoDB storage backends.

## Table of Contents

- [Installation](#installation)
- [Quick Start](#quick-start)
- [How It Works](#how-it-works)
- [Storage Backends](#storage-backends)
- [Semantic Caching](#semantic-caching)
- [Framework Integrations](#framework-integrations)
  - [Express](#express)
  - [Hono](#hono)
  - [NestJS](#nestjs)
- [CLI](#cli)
- [Examples](#examples)
- [API Reference](#api-reference)
- [Configuration](#configuration)
- [Limitations](#limitations)

---

## Installation

```bash
npm install llm-cacher
```

Install the storage backend you need (all are optional peer dependencies):

```bash
# Redis
npm install ioredis

# SQLite
npm install better-sqlite3

# DynamoDB
npm install @aws-sdk/client-dynamodb

# Semantic caching with local model (no API key needed)
npm install @huggingface/transformers

# Semantic caching with OpenAI embeddings
npm install openai

# Gemini / Mistral adapters — install the SDK you use
npm install @google/genai
npm install @mistralai/mistralai

# HNSW index (only needed for 10 000+ cached entries)
npm install hnswlib-node
```

---

## Quick Start

### OpenAI

```ts
import OpenAI from 'openai'
import { createCachedClient } from 'llm-cacher'

const openai = createCachedClient(new OpenAI(), {
  ttl: '24h',
  storage: 'memory',
})

// First call hits the API
const res1 = await openai.chat.completions.create({
  model: 'gpt-4o',
  messages: [{ role: 'user', content: 'What is 2+2?' }],
})

// Second identical call is served from cache instantly
const res2 = await openai.chat.completions.create({
  model: 'gpt-4o',
  messages: [{ role: 'user', content: 'What is 2+2?' }],
})
```

### Anthropic

```ts
import Anthropic from '@anthropic-ai/sdk'
import { createCachedAnthropicClient } from 'llm-cacher'

const anthropic = createCachedAnthropicClient(new Anthropic(), {
  ttl: '12h',
  storage: 'sqlite',
})

const msg = await anthropic.messages.create({
  model: 'claude-opus-4-7',
  max_tokens: 1024,
  messages: [{ role: 'user', content: 'Hello!' }],
})
```

### Gemini

```ts
import { GoogleGenAI } from '@google/genai'
import { createCachedGeminiClient } from 'llm-cacher'

const ai = createCachedGeminiClient(new GoogleGenAI({}), {
  ttl: '24h',
  storage: 'sqlite',
})

const res = await ai.models.generateContent({
  model: 'gemini-2.5-flash',
  contents: 'Hello!',
})
console.log(res.text) // getters work on cache hits too
```

Both `generateContent` and `generateContentStream` are cached.

### Mistral

```ts
import { Mistral } from '@mistralai/mistralai'
import { createCachedMistralClient } from 'llm-cacher'

const mistral = createCachedMistralClient(new Mistral({ apiKey: process.env.MISTRAL_API_KEY }), {
  ttl: '24h',
  storage: 'sqlite',
})

const res = await mistral.chat.complete({
  model: 'mistral-large-latest',
  messages: [{ role: 'user', content: 'Hello!' }],
})
```

Both `chat.complete` and `chat.stream` are cached.

---

## How It Works

Requests are cached by a **SHA-256 hash** of the request parameters (model, messages, temperature, etc.). The `stream` flag is excluded from the key, so a streaming and a non-streaming call with the same parameters share one key. Each still needs its own entry type, though: one can't be served from the other's entry, and alternating between them replaces the entry each time (see [Limitations](https://yar-solodovnikov.github.io/llm-cacher/guide/limitations#streaming)). Attribution params that don't affect the answer — `user`, `safety_identifier`, `metadata`, `prompt_cache_key`, `store` (and Gemini's `config.labels`) — are excluded too, so a per-user id doesn't split the cache.

- **Cache hit**: the response is returned immediately without calling the LLM API.
- **Cache miss**: the request goes to the API, the response is stored, then returned.
- **Streaming**: chunks are accumulated, stored as a list, and replayed as an `AsyncGenerator` on subsequent calls — the caller's code doesn't need to change.

---

## Storage Backends

### Memory (default, no extra deps)

```ts
createCachedClient(client, {
  ttl: '1h',
  storage: 'memory',
  maxSize: 500, // max entries, evicts oldest (LRU), default: 1000
})
```

### File (JSON, useful for local dev and CI)

```ts
createCachedClient(client, {
  storage: 'file',
  storagePath: './llm-cacher.json',
})
```

### Redis

```ts
import { RedisStorage } from 'llm-cacher'
import Redis from 'ioredis'

createCachedClient(client, {
  storage: new RedisStorage({ client: new Redis(), keyPrefix: 'llm:' }),
})
```

### SQLite (great for single-process apps and scripts)

```ts
import { SQLiteStorage } from 'llm-cacher'

createCachedClient(client, {
  storage: new SQLiteStorage({ path: './llm-cacher.db' }),
  ttl: '7d',
})
```

### DynamoDB

```ts
import { DynamoDBStorage } from 'llm-cacher'

createCachedClient(client, {
  storage: new DynamoDBStorage({
    tableName: 'llm-cache',
    region: 'us-east-1',
  }),
  ttl: '24h',
})
```

DynamoDB table requirements: partition key `pk` (String), optional TTL attribute `ttl` (Number). Enable TTL on the `ttl` attribute in the AWS console for automatic expiry.

To use different attribute names, pass `keyAttribute`, `valueAttribute`, or `ttlAttribute` to the constructor:

```ts
new DynamoDBStorage({
  tableName: 'llm-cache',
  region: 'us-east-1',
  keyAttribute: 'cacheKey',   // default: 'pk'
  valueAttribute: 'payload',  // default: 'value'
  ttlAttribute: 'expiresAt',  // default: 'ttl'
})
```

### Error Handling

If the storage backend is unavailable, you can choose to fall through to the LLM API instead of throwing:

```ts
createCachedClient(client, {
  storage: new RedisStorage({ client }),
  onStorageError: 'throw', // default: 'passthrough'
})
```

---

## Semantic Caching

Semantic caching matches **similar** prompts, not just identical ones. "How do I reset my password?" and "I forgot my password, how do I reset it?" can share the same cache entry. How close counts as "similar" is set by `threshold` — see [Choosing a threshold](https://yar-solodovnikov.github.io/llm-cacher/guide/semantic#choosing-a-threshold).

Only the latest user message may differ: a semantic hit requires the same `model`, the same other parameters (`temperature`, `tools`, `response_format`, `system`, Gemini's `config`, …) and the same earlier turns of the conversation, so an answer is never reused across models, output formats or conversations.

### Using a local model (no API key)

```ts
import { LocalEmbedder } from 'llm-cacher'

createCachedClient(client, {
  storage: 'sqlite',
  semantic: {
    embedder: new LocalEmbedder(), // downloads a ~90 MB model on first use
    threshold: 0.92,               // cosine similarity 0–1, higher = stricter
  },
})
```

### Using OpenAI embeddings

```ts
import OpenAI from 'openai'
import Redis from 'ioredis'
import { OpenAIEmbedder, RedisStorage } from 'llm-cacher'

createCachedClient(client, {
  storage: new RedisStorage({ client: new Redis() }),
  semantic: {
    embedder: new OpenAIEmbedder({ client: new OpenAI() }),
    threshold: 0.95,
    indexType: 'hnsw', // 'flat' (default, O(N)) or 'hnsw' (O(log N), needs hnswlib-node)
  },
})
```

`indexType: 'hnsw'` is recommended when you expect more than ~10 000 cached entries. The index grows automatically when it fills up.

Embeddings are stored with each entry, so after a restart the semantic index is rebuilt from a persistent backend (SQLite, file, Redis, DynamoDB) on the first semantic lookup.

---

## Framework Integrations

`withCache` / `wrap` accept an OpenAI, Anthropic, Gemini or Mistral client — the SDK is detected from the client's shape (pass `'openai' | 'anthropic' | 'gemini' | 'mistral'` as the second argument to set it explicitly). A client that matches no supported SDK throws instead of being passed through uncached.

### Express

```ts
import express from 'express'
import OpenAI from 'openai'
import { llmCacheMiddleware } from 'llm-cacher/express'

const app = express()
app.use(llmCacheMiddleware({ ttl: '24h', storage: 'memory' }))

app.post('/chat', async (req, res) => {
  const openai = req.withCache(new OpenAI())
  const response = await openai.chat.completions.create({
    model: 'gpt-4o',
    messages: req.body.messages,
  })
  res.json(response)
})
```

### Hono

```ts
import { Hono } from 'hono'
import OpenAI from 'openai'
import { llmCacheMiddleware } from 'llm-cacher/hono'

const app = new Hono()
app.use(llmCacheMiddleware({ ttl: '24h', storage: 'sqlite' }))

app.post('/chat', async (c) => {
  const openai = c.get('withCache')(new OpenAI())
  const response = await openai.chat.completions.create({
    model: 'gpt-4o',
    messages: await c.req.json(),
  })
  return c.json(response)
})
```

### NestJS

```ts
// app.module.ts
import { Module } from '@nestjs/common'
import Redis from 'ioredis'
import { LlmCacheModule } from 'llm-cacher/nestjs'
import { RedisStorage } from 'llm-cacher'

@Module({
  imports: [
    LlmCacheModule.forRoot({
      ttl: '24h',
      storage: new RedisStorage({ client: new Redis() }),
      onStorageError: 'passthrough',
    }),
  ],
})
export class AppModule {}
```

```ts
// chat.service.ts
import { Injectable } from '@nestjs/common'
import OpenAI from 'openai'
import { LlmCacheService, InjectLlmCache } from 'llm-cacher/nestjs'

@Injectable()
export class ChatService {
  private readonly openai: OpenAI

  constructor(@InjectLlmCache() private readonly llmCache: LlmCacheService) {
    this.openai = this.llmCache.wrap(new OpenAI())
  }

  async chat(messages: OpenAI.ChatCompletionMessageParam[]) {
    return this.openai.chat.completions.create({ model: 'gpt-4o', messages })
  }
}
```

---

## CLI

The CLI lets you inspect and manage cache files without writing code.

```bash
npx llm-cacher --help
```

```
Commands:
  stats   Show cache statistics
  list    List cached entries
  prune   Delete expired entries
  clear   Delete all cached entries

Options:
  --storage  Storage type: file | sqlite (default: sqlite)
  --path     Path to cache file (default: ./llm-cacher.db or ./llm-cacher.json)
  --limit    Max entries to list (default: 20)
  --table    SQLite table name (default: llm_cache)
```

**Examples:**

```bash
# SQLite stats
npx llm-cacher stats --storage sqlite --path ./llm-cacher.db

# List entries in a JSON cache
npx llm-cacher list --storage file --path ./llm-cacher.json --limit 10

# Delete expired entries from a SQLite cache
npx llm-cacher prune --storage sqlite --path ./llm-cacher.db

# Clear SQLite cache
npx llm-cacher clear --storage sqlite --path ./llm-cacher.db
```

---

## Examples

Runnable examples are in the [`examples/`](examples/) folder. Requires `OPENAI_API_KEY`.

| File | What it shows |
|---|---|
| [`basic.ts`](examples/basic.ts) | Memory cache — first call vs cached call, timing comparison |
| [`streaming.ts`](examples/streaming.ts) | Streaming request on first call, chunk replay from cache on second |
| [`with-redis.ts`](examples/with-redis.ts) | Redis storage with `onStorageError: 'passthrough'` |
| [`semantic.ts`](examples/semantic.ts) | Local embedder — different phrasings hit the same cache entry |

```bash
npx tsx examples/basic.ts
npx tsx examples/streaming.ts
npx tsx examples/semantic.ts     # needs: npm install @huggingface/transformers
npx tsx examples/with-redis.ts   # needs: Redis on localhost:6379
```

---

## API Reference

### `createCachedClient(client, options?)`

Wraps any OpenAI-compatible client with caching. Returns a `Proxy` with the same TypeScript type as the original.

### `createCachedAnthropicClient(client, options?)`

Same as above but for Anthropic's `messages.create`.

### `createCachedGeminiClient(client, options?)`

For `@google/genai` — caches `models.generateContent` and `models.generateContentStream`. Cached responses are restored as `GenerateContentResponse` instances. `config.httpOptions` and `config.abortSignal` are excluded from the cache key.

### `createCachedMistralClient(client, options?)`

For `@mistralai/mistralai` — caches `chat.complete` and `chat.stream`.

### `LlmCacheOptions`

| Option | Type | Default | Description |
|---|---|---|---|
| `ttl` | `string \| number` | `undefined` | Time-to-live. String: `"24h"`, `"30m"`, `"7d"`, `"500ms"`. Number: milliseconds. |
| `storage` | `'memory' \| 'file' \| 'sqlite' \| IStorage` | `'memory'` | Storage backend. Pass an `IStorage` instance for Redis/DynamoDB. |
| `storagePath` | `string` | see below | File path for `'file'` (default `./llm-cacher.json`) or `'sqlite'` (default `./llm-cacher.db`). |
| `maxSize` | `number` | `1000` | Max entries for `'memory'` storage. |
| `onStorageError` | `'throw' \| 'passthrough'` | `'passthrough'` | Behaviour when the storage fails. `'passthrough'` treats a failed read as a miss and ignores a failed write. `'throw'` rethrows read errors; a failed write never fails a request whose response was already received, and is reported as a `LLM_CACHER_STORAGE_WRITE` process warning instead. |
| `semantic` | `SemanticOptions` | `undefined` | Enable semantic matching. |

### `SemanticOptions`

| Option | Type | Default | Description |
|---|---|---|---|
| `embedder` | `IEmbedder` | required | Embedding model to use. |
| `threshold` | `number` | `0.92` | Minimum cosine similarity (0–1) to count as a cache hit. |
| `indexType` | `'flat' \| 'hnsw'` | `'flat'` | Search index. Use `'hnsw'` for large caches (10k+ entries). |
| `restore` | `boolean` | `true` | Rebuild the in-memory index from the storage on the first semantic lookup. Reads every stored entry once — see [Limitations](https://yar-solodovnikov.github.io/llm-cacher/guide/limitations#semantic-caching). |
| `restoreLimit` | `number` | unlimited | Stop restoring after this many entries (in no particular order). |

### Storage classes

| Class | Package | Description |
|---|---|---|
| `MemoryStorage` | built-in | LRU in-memory cache. |
| `FileStorage` | built-in | JSON file. |
| `RedisStorage` | `ioredis` | Redis via ioredis. |
| `SQLiteStorage` | `better-sqlite3` | SQLite file. |
| `DynamoDBStorage` | `@aws-sdk/client-dynamodb` | AWS DynamoDB. |

**Resource cleanup:** Call the appropriate method when your process shuts down to release connections and background timers:

```ts
memoryStorage.destroy()   // stops the expiry sweep timer
sqliteStorage.close()     // closes the SQLite connection
await redisStorage.quit() // disconnects from Redis
```

### Embedders

| Class | Package | Dimensions | Description |
|---|---|---|---|
| `LocalEmbedder` | `@huggingface/transformers` | 384 | `all-MiniLM-L6-v2`, runs locally. |
| `OpenAIEmbedder` | `openai` | 1536 | `text-embedding-3-small` (`text-embedding-3-large`: 3072). |

---

## Configuration

### TTL format

| String | Meaning |
|---|---|
| `"500ms"` | 500 milliseconds |
| `"30m"` | 30 minutes |
| `"24h"` | 24 hours |
| `"7d"` | 7 days |

A numeric value is treated as milliseconds.

### Custom storage

Implement `IStorage` to plug in any backend:

```ts
import type { IStorage, CacheEntry } from 'llm-cacher'

class MyStorage implements IStorage {
  async get(key: string): Promise<CacheEntry | null> { ... }
  async set(key: string, entry: CacheEntry): Promise<void> { ... }
  async delete(key: string): Promise<void> { ... }
  async clear(): Promise<void> { ... }
  // optional — lets the semantic index be rebuilt after a restart
  async *entries(): AsyncIterable<CacheEntry> { ... }
  // optional — report entries the backend evicts on its own (e.g. an LRU limit), so the
  // in-memory semantic index drops them too; entries with a TTL are dropped either way
  onRemove(listener: (key: string) => void): () => void { ... }
}

createCachedClient(client, { storage: new MyStorage() })
```

---

## Limitations

- **Only the main generation methods are cached:** OpenAI `chat.completions.create`, Anthropic `messages.create`, Gemini `models.generateContent` / `generateContentStream`, Mistral `chat.complete` / `chat.stream`. Everything else on the client — SDK helpers like Anthropic's `messages.stream()` or OpenAI's `chat.completions.parse()`, the Responses API, Gemini chat sessions — works as usual but uncached.
- **Cached methods return plain data:** `create()` returns a plain `Promise`, not `APIPromise`, so `.withResponse()` / `.asResponse()` aren't available. Streams come back as an `AsyncGenerator` for `for await`, not as the SDK's `Stream` / `EventStream` (`.toReadableStream()`, `.tee()`, `.controller`, `.getReader()` aren't available).
- **Hits are replayed as-is:** the original `id`, `created` and `usage` are returned. With `storage: 'memory'`, a hit is the same object that was cached, so mutating it changes the entry.
- **Streams are cached only when fully consumed.** Identical concurrent requests all miss (no request coalescing).
- **Semantic caching** indexes text-only prompts, and may serve an answer generated for another user's similar prompt — don't enable it for personalized prompts.

Full details: [Limitations](https://yar-solodovnikov.github.io/llm-cacher/guide/limitations).

## License

MIT

## ❤️ Support

If `llm-cacher` saves you money on LLM bills, consider supporting development:

- ☕ [Buy me a coffee](https://buymeacoffee.com/yaroslavsolo) — quick one-time support
- 💖 [GitHub Sponsors](https://github.com/sponsors/yar-solodovnikov) — monthly support


