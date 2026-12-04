# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.2.0] - 2026-12-04

### Added
- Optional `IStorage.onRemove(listener)` — a storage reports the keys it removes on its own, so the semantic index drops them. Implemented by `MemoryStorage`
- Optional `expiresAt` argument on `SimilarityEngine.add()`
- `--table` option in the CLI for SQLite caches created with a custom `tableName`
- `SQLiteStorage.prune()` and `FileStorage.prune()` delete expired entries and return how many were removed; `llm-cacher prune` does the same from the CLI

### Changed
Behaviour that may need attention when upgrading. Details are under Fixed.
- Invalid options now throw when the client is created instead of silently disabling caching: a `storage` value other than `'memory'`, `'file'`, `'sqlite'` or a storage instance, and a `semantic.threshold` outside (0, 1]
- Semantic matching compares only the latest user message; the system prompt and earlier turns must match exactly. Fewer multi-turn requests hit semantically, and multi-turn entries cached by earlier versions no longer match semantically (exact matches are unaffected)
- `IEmbedder.embed()` may return `null`. Custom embedders keep working unchanged; code that calls `embed()` directly must handle `null`
- Requests with a latest message longer than `LocalEmbedder`'s input limit (512 tokens) are cached by exact match only
- `FileStorage` throws on read errors other than a missing file (e.g. permissions) instead of treating them as an empty cache, and moves a file that is not valid JSON aside instead of overwriting it
- The CLI exits with an error on an unknown `--storage` value

### Fixed
- Semantic caching served wrong answers behind a long system prompt or conversation history. The whole conversation was embedded as one text, and `LocalEmbedder` silently truncates input at 512 tokens, so the actual question was cut off and different questions matched each other (similarity 1.0). Now only the latest user message is embedded, and the system prompt and earlier turns are part of the semantic scope, so they must match exactly. Single-turn entries cached by earlier versions stay compatible; multi-turn entries no longer match semantically
- `LocalEmbedder.embed()` returns `null` instead of a truncated embedding for text longer than the model's input limit; such requests are cached by exact match only. `IEmbedder.embed()` may now return `null`
- The in-memory semantic index grew without bound: entries that the storage expired or evicted kept their vectors in memory until a lookup happened to hit their exact key, and the flat index kept scanning them. The index now tracks each entry's TTL, skips expired entries and sweeps them as new ones are added (amortized O(1)), and drops entries that `MemoryStorage` evicts at `maxSize`
- A semantic lookup whose closest match had expired returned a miss even when another live entry was above the threshold; expired entries are now skipped during the search
- `FileStorage` could lose the whole cache: it rewrote the file in place, so a crash mid-write left truncated JSON, which the next read silently treated as an empty cache and the next write then overwrote. Writes now go to a temporary file that is renamed over the cache file; a file that is not valid JSON is moved aside to `<path>.corrupt-<timestamp>` with a `LLM_CACHER_CORRUPT_FILE` warning; and read errors other than a missing file (e.g. permissions) are thrown instead of being treated as an empty cache
- Expired entries in `SQLiteStorage` and `FileStorage` were only deleted when their own key was read again, so the cache grew without bound. SQLite now deletes expired rows during writes, at most once a minute, using a new index on `expires_at`; `FileStorage` drops them whenever it rewrites the file
- An embedder whose vectors didn't match its declared `dimensions` silently broke semantic caching: the HNSW index threw on every add, the flat index compared vectors of different lengths, and a restart skipped every stored vector. `CacheManager` now checks each vector, emits a `LLM_CACHER_EMBEDDING_DIMENSIONS` warning naming the right value, and caches such requests by exact match only
- `OpenAIEmbedder` declared 1536 dimensions for `text-embedding-3-large`, which returns 3072; known models now default to their native size
- With `onStorageError: 'throw'`, failed cache writes were silently ignored. They still don't fail a request whose response was already received, but are now reported as a `LLM_CACHER_STORAGE_WRITE` process warning; the docs now say what each mode does with reads and writes
- `RedisStorage`, `DynamoDBStorage` and `SQLiteStorage` threw from `get()` on a value that is not valid JSON; it is now a miss, as it already was in `entries()`
- The CLI treated an unknown `--storage` value as `file` in `stats` and `list` but as `sqlite` in `clear`; it now exits with an error. `clear` no longer creates an empty SQLite database when the path doesn't exist
- An unknown `storage` value (e.g. `'redis'`) was used as the storage itself: every lookup failed and `onStorageError: 'passthrough'` hid it, so the client silently never cached. It now throws when the client is created. The NestJS `forRoot()` JSDoc example used exactly this value; it now passes a `RedisStorage`
- `semantic.threshold` was not validated, so a typo like `92` for `0.92` silently disabled semantic matching. Values outside (0, 1] now throw
- Docs: the local embedding model downloads ~90 MB (the fp32 ONNX file), not ~22–25 MB
- Docs: README and Quick Start said streaming and non-streaming calls share one cache entry; they share a key but can't serve each other, as the Limitations page already said
- Docs: the API reference was missing `LocalEmbedder`'s `dimensions` option and `CacheEntry`'s `embedding` / `scope` fields; Quick Start no longer lists `hnswlib-node` as required for semantic caching (it is only needed for `indexType: 'hnsw'`)
- Docs: the semantic caching example ("What is 2+2?" / "What does 2 plus 2 equal?") does not actually match at the default threshold — the real similarity is 0.854. Replaced it with pairs measured to hit, and added a "Choosing a threshold" section showing why the threshold shouldn't be lowered casually ("What is 2+2?" vs "What is 2+3?" scores 0.905)
- Docs: em/en dashes shown as "â€”" on the docs site because of a file encoding error

## [1.1.0] - 2026-11-03

### Added
- `createCachedGeminiClient` — caches `models.generateContent` and `models.generateContentStream` of `@google/genai`; cached responses are restored as `GenerateContentResponse` so `.text` and other getters survive serializing storage backends; `config.httpOptions` / `config.abortSignal` are excluded from the cache key; semantic text includes `config.systemInstruction`
- `createCachedMistralClient` — caches `chat.complete` and `chat.stream` of `@mistralai/mistralai`
- `@google/genai` and `@mistralai/mistralai` as optional peer dependencies
- Express / Hono / NestJS integrations accept OpenAI, Anthropic, Gemini and Mistral clients, detected from the client's shape; pass the provider as a second argument to `withCache` / `wrap` to set it explicitly
- `detectProvider(client)` and the `LlmProvider` type
- Semantic index persistence: entries store their embedding and scope, and `CacheManager` rebuilds the index from storage on the first semantic lookup via the new optional `IStorage.entries()` (implemented by all built-in backends)
- `semantic.restore` (default `true`) and `semantic.restoreLimit` options to turn off or cap rebuilding the semantic index from storage — the rebuild reads every stored entry, a full `Scan` on DynamoDB
- Optional `scope` argument on `SimilarityEngine.add()` / `findSimilar()` and `CacheManager.get()` / `set()`; entries only match queries with the same scope (HNSW uses a search filter, so a single index is still shared)
- Limitations page in the docs (and a summary in the README): which methods are cached, plain return types instead of `APIPromise` / SDK stream classes, replayed `usage`, shared references with memory storage, stream and concurrency caveats, semantic caching privacy
- `npm run test:dist` — smoke tests that load the built ESM and CJS bundles like a user's app (optional peer deps, `storage: 'sqlite'`, HNSW, semantic restore, Gemini hydration); runs in CI after the build and before `npm publish`

### Changed
- Semantic matches now require identical non-prompt parameters (`model`, `temperature`, `tools`, `response_format`, Anthropic `system`, Gemini `config`, …) — only the prompt may differ. Expect fewer semantic hits if your requests vary these parameters
- Attribution params (`user`, `safety_identifier`, `metadata`, `prompt_cache_key`, `store`, Gemini `config.labels`) are no longer part of the cache key or semantic scope, so requests that differ only in them share a cache entry. To isolate users, use a separate storage or `keyPrefix` per user
- `withCache` / `wrap` in the framework integrations throw for a client that matches no supported SDK, instead of returning it uncached
- SDK helper methods that are not cached (e.g. Mistral `chat.parse()`) now always run against the original SDK object, uncached
- Cache entries written with semantic caching enabled are larger: they include the prompt embedding (~8 KB with `LocalEmbedder`, ~30 KB with `OpenAIEmbedder`)

### Fixed
- The `bin` entry was written as `./dist/cli.cjs`, which newer npm versions treat as invalid and strip on publish, so the `llm-cacher` CLI would be missing from the package. `test:dist` now fails if `npm publish` would rewrite `package.json`
- Semantic matching compared only the prompt text, so a paraphrased request could be served a response generated by a different `model`, with different `temperature` / `tools` / `response_format`, or (Anthropic) a different `system` prompt
- ESM build: optional peer dependencies were loaded with a bare `require()`, which throws `Dynamic require of "…" is not supported` in the ESM bundle — `storage: 'sqlite'`, `SQLiteStorage`, `RedisStorage` without a client, `DynamoDBStorage`, `LocalEmbedder` and `indexType: 'hnsw'` all failed for `import` users. They are now loaded via `createRequire` in the ESM bundle
- Anthropic `messages.stream()` threw `withResponse is not a function` on a cached client: SDK helper methods were called with the proxy as `this` and reached the cached `create()`, which returns a plain Promise. Methods that are not cached are now bound to the original SDK object, so helpers (`messages.stream()`, OpenAI `chat.completions.parse()` / `stream()` / `runTools()`, …) work as in the plain SDK — uncached
- Express / Hono / NestJS integrations always applied the OpenAI adapter, so an Anthropic client passed to `withCache` / `wrap` was silently left uncached
- Passing a per-user id (`user`, `metadata`, …) gave every user a separate cache, so identical questions from different users never hit
- The semantic index lived only in memory, so with a persistent backend (SQLite, file, Redis, DynamoDB) previously cached entries were reachable by exact match only after a restart
- HNSW index grows (doubles `maxElements`) when full; previously `addPoint` threw past 100 000 entries and, with `onStorageError: 'passthrough'`, new entries silently stopped being semantically indexed
- An embedder failure in `CacheManager.set()` no longer depends on write order — the response is always cached for exact matches before the error is reported
- Gemini: cached responses are restored with the `GenerateContentResponse` class from the same module format the app uses, so `instanceof` checks hold in CommonJS too
- Adapters now forward the second argument of the wrapped method (request options such as `signal` or `timeout`) to the SDK instead of dropping it

## [1.0.7] - 2026-05-18

### Fixed
- DynamoDB invalid-type test was a false positive — rewrote test to mock `GetItemCommand` response directly so the type guard is exercised correctly

### Tests
- Expanded coverage across all storage backends: stream entry roundtrips, invalid-type guards, expired-entry skips, JSON corruption handling
- Added `CacheManager` edge-case tests: TTL propagation, embedder error passthrough/rethrow, storage error on `set`
- Added `SimilarityEngine` no-op guard tests for removing non-existent keys
- Added Anthropic adapter storage-error passthrough test
- Added `OpenAIEmbedder` test for completely missing `data` property in API response

## [1.0.6] - 2026-05-18

No functional changes. Version bump to resolve a publish conflict.

## [1.0.5] - 2026-05-17

### Fixed
- `OpenAIEmbedder` — safe optional chaining on `response.data` prevents a crash when the OpenAI API returns an unexpected shape
- `DynamoDBStorage.get()` — TTL expiry now checked against millisecond-precise `expiresAt` field; DynamoDB's native TTL cleanup is eventual and seconds-rounded, so stale entries could be returned for up to 999 ms after expiry
- `DynamoDBStorage.get()` — corrected `ExpressionAttributeNames` mapping that caused a query error when the key attribute name is a reserved word
- `DynamoDBStorage.clear()` — fixed deletion logic that left entries behind
- `buildCachedCreate` (shared adapter) — storage errors after a response or stream has already been delivered are now swallowed instead of propagating to the caller
- `extractText` — tightened type guard to reject non-array `messages` fields before accessing elements
- `SimilarityEngine` — `remove()` now safely no-ops when the key does not exist in the index
- `LocalEmbedder` — improved error handling for model load and inference failures

### Added
- GitHub Actions CI workflow (`ci.yml`)
- Docker Compose setup for local Redis and DynamoDB integration testing
- Integration tests for `RedisStorage` and `DynamoDBStorage` (opt-in via separate vitest config)
- Unit tests: `LocalEmbedder`, `OpenAIEmbedder`, `DynamoDBStorage`, `SimilarityEngine`, OpenAI adapter, semantic cache flow

### Security
- Updated dependencies to resolve Dependabot alerts (esbuild, vite, and related tooling)

## [1.0.4] - 2026-05-16

### Docs
- Improved README examples and storage backend documentation

## [1.0.3] - 2026-05-15

### Fixed
- CLI binary shebang (`#!/usr/bin/env node`) was not written to the built output; fixed via a `tsup` `onSuccess` hook that patches the file after compilation — ensures `npx llm-cacher` and global installs work correctly

## [1.0.2] - 2026-05-15

### Fixed
- Initial attempt to fix CLI shebang for npm global installs

## [1.0.1] - 2026-05-15

### Changed
- Renamed package and repository to `llm-cacher`
- Added npm publish GitHub Actions workflow
- Added README badges (npm version, license, CI status)

## [1.0.0] - 2026-05-14

### Added
- **Exact caching** — SHA-256 keyed cache for identical prompts; zero-latency replay for both full responses and streaming chunks
- **Semantic caching** — cosine similarity (flat) and HNSW index modes; configurable similarity threshold; embedding-based deduplication of near-identical prompts
- **Storage backends**
  - `MemoryStorage` — in-process LRU cache with configurable max size
  - `FileStorage` — JSON file persistence, no external dependencies
  - `SQLiteStorage` — embedded SQLite via `better-sqlite3`
  - `RedisStorage` — Redis via `ioredis`
  - `DynamoDBStorage` — AWS DynamoDB with native TTL support
- **AI provider adapters**
  - `createCachedClient` — transparent proxy wrapper for the OpenAI SDK
  - `createCachedAnthropicClient` — transparent proxy wrapper for the Anthropic SDK
- **Embeddings**
  - `LocalEmbedder` — on-device embeddings via `@huggingface/transformers` (no API key required)
  - `OpenAIEmbedder` — embeddings via the OpenAI embeddings API
- **Framework integrations**
  - `llmCacheMiddleware` for Express
  - `llmCacheMiddleware` for Hono
  - `LlmCacheModule` for NestJS
- **CLI** — `llm-cacher stats | list | clear` with `--storage` and `--path` flags
- **TTL** — flexible TTL configuration: number (ms), string (`'1h'`, `'30m'`, `'7d'`), or disabled
- **Error strategy** — `onStorageError: 'passthrough'` (default) silently falls through to the LLM; `'throw'` surfaces storage errors to the caller
- TypeScript-first with full type exports and dual CJS/ESM build

[Unreleased]: https://github.com/yar-solodovnikov/llm-cacher/compare/v1.2.0...HEAD
[1.2.0]: https://github.com/yar-solodovnikov/llm-cacher/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/yar-solodovnikov/llm-cacher/compare/v1.0.7...v1.1.0
[1.0.7]: https://github.com/yar-solodovnikov/llm-cacher/compare/v1.0.6...v1.0.7
[1.0.6]: https://github.com/yar-solodovnikov/llm-cacher/compare/v1.0.5...v1.0.6
[1.0.5]: https://github.com/yar-solodovnikov/llm-cacher/compare/v1.0.4...v1.0.5
[1.0.4]: https://github.com/yar-solodovnikov/llm-cacher/compare/v1.0.3...v1.0.4
[1.0.3]: https://github.com/yar-solodovnikov/llm-cacher/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/yar-solodovnikov/llm-cacher/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/yar-solodovnikov/llm-cacher/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/yar-solodovnikov/llm-cacher/releases/tag/v1.0.0
