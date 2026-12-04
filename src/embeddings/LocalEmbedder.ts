import type { IEmbedder } from './IEmbedder'
import { DEFAULT_EMBEDDING_DIMENSIONS } from '../constants'
import { requireOptional } from '../utils/optionalDeps'

// all-MiniLM-L6-v2 — 384 dims, ~90 MB download (fp32 ONNX), no API key needed
const DEFAULT_MODEL = 'Xenova/all-MiniLM-L6-v2'
const PIPELINE_TASK = 'feature-extraction'
const POOLING_STRATEGY = 'mean'

type Tokenizer = {
  (text: string): { input_ids: { dims: number[] } }
  model_max_length?: number
}

function isTooLong(tokenizer: Tokenizer | undefined, text: string): boolean {
  const limit = tokenizer?.model_max_length
  if (!tokenizer || !limit || !Number.isFinite(limit)) return false
  // called without options, the tokenizer does not truncate; the count includes special tokens
  const dims = tokenizer(text).input_ids.dims
  return dims[dims.length - 1] > limit
}

export interface LocalEmbedderOptions {
  model?: string
  dimensions?: number
}

export class LocalEmbedder implements IEmbedder {
  readonly dimensions: number
  private readonly model: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private pipelinePromise: Promise<any> | null = null

  constructor(opts: LocalEmbedderOptions = {}) {
    this.model = opts.model ?? DEFAULT_MODEL
    this.dimensions = opts.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private getPipeline(): Promise<any> {
    if (this.pipelinePromise) return this.pipelinePromise
    const { pipeline } = requireOptional('@huggingface/transformers') as typeof import('@huggingface/transformers')
    this.pipelinePromise = pipeline(PIPELINE_TASK, this.model).catch((err: unknown) => {
      this.pipelinePromise = null
      throw err
    })
    return this.pipelinePromise
  }

  async embed(text: string): Promise<number[] | null> {
    const extractor = await this.getPipeline().catch((err: unknown) => {
      this.pipelinePromise = null
      throw err
    })
    // The pipeline silently truncates input to the model's limit, so two prompts that differ
    // only past it would embed identically and serve each other's answers
    if (isTooLong(extractor.tokenizer, text)) return null
    const output = await extractor(text, { pooling: POOLING_STRATEGY, normalize: true })
    return Array.from(output.data as Float32Array) as number[]
  }
}
