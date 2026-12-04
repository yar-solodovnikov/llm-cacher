import { MemoryStorage } from '../storage/MemoryStorage'
import { FileStorage } from '../storage/FileStorage'
import { SQLiteStorage } from '../storage/SQLiteStorage'
import { CacheManager } from '../core/CacheManager'
import { KeyBuilder } from '../core/KeyBuilder'
import type { IStorage } from '../storage/IStorage'
import { ENTRY_TYPE_FULL, ENTRY_TYPE_STREAM } from '../storage/IStorage'
import type { LlmCacheOptions } from './base'
import { DEFAULT_FILE_PATH, DEFAULT_SQLITE_PATH, STORAGE_TYPE_MEMORY, STORAGE_TYPE_FILE, STORAGE_TYPE_SQLITE } from '../constants'

function isStorage(value: unknown): value is IStorage {
  const s = value as Partial<IStorage> | null
  return s != null && typeof s === 'object' && typeof s.get === 'function' && typeof s.set === 'function'
}

export function resolveStorage(opts: LlmCacheOptions): IStorage {
  const s = opts.storage
  if (!s || s === STORAGE_TYPE_MEMORY) return new MemoryStorage({ maxSize: opts.maxSize })
  if (s === STORAGE_TYPE_FILE) return new FileStorage({ path: opts.storagePath ?? DEFAULT_FILE_PATH })
  if (s === STORAGE_TYPE_SQLITE) return new SQLiteStorage({ path: opts.storagePath ?? DEFAULT_SQLITE_PATH })
  // Anything else would fail on every lookup, and onStorageError: 'passthrough' would hide
  // that — the client would just never cache. Fail at setup instead.
  if (!isStorage(s)) {
    throw new Error(
      `llm-cacher: unknown storage ${JSON.stringify(s)}. Use '${STORAGE_TYPE_MEMORY}', '${STORAGE_TYPE_FILE}' or ` +
      `'${STORAGE_TYPE_SQLITE}', or pass a storage instance such as new RedisStorage(...) or new DynamoDBStorage(...)`,
    )
  }
  return s
}

export function buildManager(options: LlmCacheOptions): CacheManager {
  return new CacheManager({
    storage: resolveStorage(options),
    ttl: options.ttl,
    onStorageError: options.onStorageError,
    semantic: options.semantic,
  })
}

async function* replayStream(chunks: unknown[], hydrate: Hydrate): AsyncGenerator<unknown> {
  for (const chunk of chunks) yield await hydrate(chunk)
}

type Params = Record<string, unknown>
type Hydrate = (value: unknown) => unknown
type OriginalMethod = (...args: unknown[]) => unknown

const USER_ROLE = 'user'

// The part of a request that semantic matching compares. Only the latest user turn is
// embedded: embedders truncate long input, so a long system prompt or conversation history
// in front of it would cut the actual question off, and every request sharing that prefix
// would look identical. Everything before the latest turn must match exactly instead.
export interface SemanticPrompt {
  // Embedded text of the latest user turn
  text: string
  // What remains of the prompt field without the latest turn (system prompt, earlier turns);
  // undefined when the latest turn is the whole prompt
  context: unknown
}

// Kept in the `user: <prompt>` form so that the documented threshold measurements still apply
export function userTurnText(text: string): string {
  return `${USER_ROLE}: ${text}`
}

export function extractMessagesPrompt(params: Params): SemanticPrompt | undefined {
  const messages = params.messages
  if (!Array.isArray(messages) || messages.length === 0) return undefined
  const last = messages[messages.length - 1] as { role?: unknown; content?: unknown } | null
  // the latest turn must be a plain-text user message (not an image, a tool result or a prefill)
  if (last == null || last.role !== USER_ROLE || typeof last.content !== 'string') return undefined
  return {
    text: userTurnText(last.content),
    context: messages.length > 1 ? messages.slice(0, -1) : undefined,
  }
}

export type CacheMode = typeof ENTRY_TYPE_FULL | typeof ENTRY_TYPE_STREAM

export interface CachedMethodOptions {
  // Prompt used for semantic matching; undefined disables semantic lookup for the request
  extractPrompt?: (params: Params) => SemanticPrompt | undefined
  // Params that form the cache key — lets adapters drop transport-only fields
  keyParams?: (params: Params) => Params
  // Param holding the prompt; everything else (model, temperature, tools...) and the prompt's
  // context form the semantic scope
  textField?: string
  // Restores SDK class instances from plain cached values (getters are lost after JSON roundtrip)
  hydrate?: Hydrate
}

const identity: Hydrate = value => value

const WRITE_WARNING_CODE = 'LLM_CACHER_STORAGE_WRITE'

// A failed cache write must not fail a request whose response was already received (and paid
// for). CacheManager.set() only rejects with onStorageError: 'throw' — report it as a warning.
function reportWriteError(err: unknown): void {
  const reason = err instanceof Error ? err.message : String(err)
  process.emitWarning(`llm-cacher: could not cache the response: ${reason}`, { code: WRITE_WARNING_CODE })
}
const DEFAULT_TEXT_FIELD = 'messages'

// Attribution / tracking params never change the generated answer, so they must not split
// the cache — otherwise apps that pass a per-user id would get a separate cache per user.
export const TRACKING_PARAMS = ['user', 'safety_identifier', 'metadata', 'prompt_cache_key', 'store'] as const

function withoutTrackingParams(params: Params): Params {
  if (!TRACKING_PARAMS.some(field => field in params)) return params
  const rest = { ...params }
  for (const field of TRACKING_PARAMS) delete rest[field]
  return rest
}

// Semantic matches must not cross model or generation params: a prompt sent to another
// model, or with different tools / response_format, can't reuse the cached answer. Nor may
// they cross conversations: the system prompt and earlier turns must be identical.
function semanticScope(keyParams: Params, textField: string, context: unknown): string {
  const { [textField]: _text, ...rest } = keyParams
  // a single-turn prompt hashes as before, so its entries stay comparable across versions
  return KeyBuilder.build(context === undefined ? rest : { ...rest, [textField]: context })
}

// Wraps one SDK method whose mode is fixed by the method itself (e.g. Gemini's
// generateContent vs generateContentStream, Mistral's chat.complete vs chat.stream).
export function buildCachedMethod(
  originalMethod: OriginalMethod,
  manager: CacheManager,
  mode: CacheMode,
  options: CachedMethodOptions = {},
) {
  const extractPrompt = options.extractPrompt ?? extractMessagesPrompt
  const hydrate = options.hydrate ?? identity
  const textField = options.textField ?? DEFAULT_TEXT_FIELD

  return async (params: Params, ...rest: unknown[]) => {
    const baseParams = withoutTrackingParams(params)
    const keyParams = options.keyParams ? options.keyParams(baseParams) : baseParams
    const key = KeyBuilder.build(keyParams)
    const prompt = extractPrompt(params)
    const text = prompt?.text
    const scope = prompt ? semanticScope(keyParams, textField, prompt.context) : undefined

    if (mode === ENTRY_TYPE_STREAM) {
      const cached = await manager.get(key, text, scope)
      if (cached?.type === ENTRY_TYPE_STREAM && cached.chunks) return replayStream(cached.chunks, hydrate)

      const stream = (await originalMethod(params, ...rest)) as AsyncIterable<unknown>
      return (async function* () {
        const chunks: unknown[] = []
        for await (const chunk of stream) {
          chunks.push(chunk)
          yield chunk
        }
        // Storage errors after full delivery must not propagate to the consumer
        await manager.set(key, { type: ENTRY_TYPE_STREAM, value: null, chunks }, text, scope).catch(reportWriteError)
      })()
    }

    const cached = await manager.get(key, text, scope)
    if (cached?.type === ENTRY_TYPE_FULL) return hydrate(cached.value)

    const response = await originalMethod(params, ...rest)
    // Storage errors must not swallow the response the caller already paid for
    await manager.set(key, { type: ENTRY_TYPE_FULL, value: response }, text, scope).catch(reportWriteError)
    return response
  }
}

// OpenAI / Anthropic style: a single create() whose mode is selected by `params.stream`
export function buildCachedCreate(
  originalCreate: OriginalMethod,
  manager: CacheManager,
) {
  const full = buildCachedMethod(originalCreate, manager, ENTRY_TYPE_FULL)
  const stream = buildCachedMethod(originalCreate, manager, ENTRY_TYPE_STREAM)
  return (params: Params, ...rest: unknown[]) => (params.stream ? stream(params, ...rest) : full(params, ...rest))
}

// Reads a property that is not cached. SDK helpers (e.g. Anthropic's messages.stream) call
// sibling methods through `this` and rely on the SDK's own return types such as APIPromise —
// bound to the original object they keep working, just without caching.
export function passThrough(target: object, prop: string | symbol): unknown {
  const value = Reflect.get(target, prop, target)
  if (typeof value !== 'function') return value
  // Proxy invariant: a non-configurable, read-only property must be returned as is
  const descriptor = Object.getOwnPropertyDescriptor(target, prop)
  if (descriptor && !descriptor.configurable && !descriptor.writable) return value
  return value.bind(target)
}

// Proxies `client[namespace][method]` for each method in `wrappers`, passing everything else through
export function wrapNamespaceMethods<T extends object>(
  client: T,
  namespace: string,
  wrappers: Record<string, (original: OriginalMethod) => (params: Params, ...rest: unknown[]) => unknown>,
): T {
  return new Proxy(client, {
    get(target, prop) {
      if (prop !== namespace) return passThrough(target, prop)

      const ns = Reflect.get(target, prop, target) as Record<string, unknown>
      return new Proxy(ns, {
        get(nsTarget, nsProp) {
          const wrap = typeof nsProp === 'string' && Object.prototype.hasOwnProperty.call(wrappers, nsProp) ? wrappers[nsProp] : undefined
          if (!wrap) return passThrough(nsTarget, nsProp)

          const original = (Reflect.get(nsTarget, nsProp, nsTarget) as OriginalMethod).bind(nsTarget)
          return wrap(original)
        },
      })
    },
  })
}
