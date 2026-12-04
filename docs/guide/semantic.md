# Semantic Caching

Exact caching only hits when prompts are byte-for-byte identical. Semantic caching goes further — it embeds prompts into vectors and finds similar cached responses using cosine similarity.

> "How do I reset my password?" and "I forgot my password, how do I reset it?" share the same cache entry.

## How it works

1. On **cache set**: the prompt text is embedded into a vector and stored alongside the response.
2. On **cache get**: the incoming prompt is embedded, then compared against all stored vectors. If the nearest match exceeds the `threshold`, that cached response is returned.

Exact match is always tried first. The semantic search only runs on a miss.

## Choosing a threshold

`threshold` is the minimum cosine similarity between two prompt embeddings for a cache hit. The default, `0.92`, is deliberately strict: a semantic hit returns an answer written for a *different* prompt, so a false hit is worse than a miss.

Measured with `LocalEmbedder` (`all-MiniLM-L6-v2`), on the text the cache actually embeds (`user: <latest message>`):

| Prompt A | Prompt B | Similarity | At `0.92` |
|---|---|---|---|
| How do I reset my password? | How can I reset my password? | 0.994 | hit |
| How do I reset my password? | I forgot my password, how do I reset it? | 0.949 | hit |
| What is 2+2? | What does 2 plus 2 equal? | 0.854 | miss |
| What is 2+2? | What is 2+3? | **0.905** | miss |
| How do I reset my password? | How do I delete my account? | 0.634 | miss |
| How do I reset my password? | How do I change my email address? | 0.497 | miss |

The "2+2" rows are the reason not to lower the threshold casually: a paraphrase of the same question scores *lower* than a different question that changes one digit. Short prompts where a single number, name or date changes the answer are a poor fit for semantic caching at any threshold.

To tune it for your traffic, log the similarity of real prompt pairs and check where true paraphrases and different questions separate. Scores depend on the embedder — `OpenAIEmbedder` produces a different distribution, so measure again if you switch.

## Scope: only the prompt may differ

Semantic matching compares the **latest user message** only: the last item of `messages` for OpenAI, Anthropic and Mistral, or the last turn of `contents` for Gemini. Everything before it must be **identical** for a semantic hit: the system prompt (a `system` message, Anthropic's `system`, Gemini's `systemInstruction`) and every earlier turn of the conversation. So must every other request parameter: `model`, `temperature`, `max_tokens`, `tools`, `response_format`, Gemini's `config`, and so on.

Only the latest message is embedded because embedding models read a limited amount of text (`all-MiniLM-L6-v2` reads 512 tokens) and silently drop the rest. If the whole conversation were embedded, a long system prompt or history would push the actual question out of view, and different questions would look identical.

For the same reason, a latest message that is itself longer than the embedder's limit (for example a RAG prompt with the question after a long context) is not semantically indexed. `LocalEmbedder` detects this and the request is cached by exact match only.

A request is cached by exact match only when its latest message is not a plain-text user message: an image, a tool result, or an assistant prefill.

This prevents a cheaper model's answer from being served for a request to a stronger one, and a plain-text answer from being served to a request that expects JSON or a tool call. Streaming and non-streaming requests with the same parameters share a scope.

## Local model (no API key)

```bash
npm install @huggingface/transformers
```

Uses `all-MiniLM-L6-v2` — a 384-dimension model (~25 MB), downloaded once and cached locally. No API key or internet connection needed at inference time.

```ts
import { LocalEmbedder } from 'llm-cacher'

createCachedClient(client, {
  storage: 'sqlite',
  semantic: {
    embedder: new LocalEmbedder(),
    threshold: 0.92,  // cosine similarity 0–1, higher = stricter
  },
})
```

## OpenAI embeddings

```bash
npm install openai
```

Uses `text-embedding-3-small` — 1536 dimensions (`text-embedding-3-large` is set to 3072 automatically). Requires an OpenAI API key; each embed call costs a small amount.

```ts
import OpenAI from 'openai'
import { OpenAIEmbedder, RedisStorage } from 'llm-cacher'
import Redis from 'ioredis'

createCachedClient(client, {
  storage: new RedisStorage({ client: new Redis() }),
  semantic: {
    embedder: new OpenAIEmbedder({ client: new OpenAI() }),
    threshold: 0.95,
  },
})
```

## Persistence across restarts

Each entry is stored together with its prompt embedding. The similarity index itself lives in memory, so after a restart it is rebuilt from the storage on the first semantic lookup (via `IStorage.entries()`, implemented by all built-in backends). Entries whose vectors come from an embedder with different dimensions are skipped.

The index follows the storage: entries stop matching once their TTL expires and are swept from memory as new ones are added, and entries that `MemoryStorage` evicts at its `maxSize` are removed right away. Entries that a backend drops on its own without a TTL (for example Redis `maxmemory` eviction, or keys deleted outside llm-cacher) stay in the index until a lookup finds them missing.

Each vector must have the length the embedder declares in `dimensions`. If it doesn't (for example a custom `LocalEmbedder` model without `dimensions` set), llm-cacher emits a `LLM_CACHER_EMBEDDING_DIMENSIONS` warning naming the right value, and requests are cached by exact match only until it is fixed.

Storing the vector adds roughly 8 KB per entry with `LocalEmbedder` (384 dims) and ~30 KB with `OpenAIEmbedder` (1536 dims).

Restoring reads every stored entry once, so for a large cache the first semantic lookup is slower — and on DynamoDB it is a full table `Scan` billed as read capacity. Cap it or turn it off:

```ts
semantic: {
  embedder: new LocalEmbedder(),
  restoreLimit: 50_000, // stop after 50k entries — remaining Scan pages are not fetched
  // restore: false,    // or don't rebuild at all; entries written from now on are still indexed
}
```

With several instances sharing one storage (e.g. Redis behind a load balancer), each instance restores the index once, at its first semantic lookup. Entries that **other** instances write after that are not added to this instance's index — they are found by exact match only until it restarts.

## HNSW index for large caches

```bash
npm install hnswlib-node
```

By default, the similarity search is **flat** (O(N) brute-force). For caches with more than ~10 000 entries, switch to the **HNSW** index for O(log N) lookup:

```ts
semantic: {
  embedder: new LocalEmbedder(),
  threshold: 0.92,
  indexType: 'hnsw',  // default: 'flat'
}
```

| Index | Complexity | Best for |
|---|---|---|
| `flat` | O(N) | < 10 000 entries |
| `hnsw` | O(log N) | 10 000+ entries |

## Threshold guide

The `threshold` is the minimum cosine similarity (0–1) required for a cache hit.

| Threshold | Behaviour |
|---|---|
| `0.99` | Near-identical only |
| `0.95` | Very similar phrasing |
| `0.92` | Default — good balance |
| `0.85` | More aggressive matching, higher false-positive risk |

Start at `0.92` and tune based on your use case. For factual Q&A you can go lower; for creative prompts stay higher.

