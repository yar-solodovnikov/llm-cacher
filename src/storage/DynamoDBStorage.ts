import type {
  DynamoDBClient,
  DynamoDBClientConfig,
  AttributeValue,
  GetItemCommand,
  PutItemCommand,
  DeleteItemCommand,
  ScanCommand,
  BatchWriteItemCommand,
} from '@aws-sdk/client-dynamodb'
import type { CacheEntry, IStorage } from './IStorage'
import { ENTRY_TYPE_FULL, ENTRY_TYPE_STREAM, isLiveEntry, parseEntry } from './IStorage'
import { requireOptional } from '../utils/optionalDeps'

type DynamoCommands = {
  GetItemCommand: typeof GetItemCommand
  PutItemCommand: typeof PutItemCommand
  DeleteItemCommand: typeof DeleteItemCommand
  ScanCommand: typeof ScanCommand
  BatchWriteItemCommand: typeof BatchWriteItemCommand
}

export interface DynamoDBStorageOptions {
  tableName: string
  region?: string
  client?: DynamoDBClient
  config?: DynamoDBClientConfig
  keyAttribute?: string
  valueAttribute?: string
  ttlAttribute?: string
}

const DEFAULT_KEY_ATTRIBUTE = 'pk'
const DEFAULT_VALUE_ATTRIBUTE = 'value'
const DEFAULT_TTL_ATTRIBUTE = 'ttl'
const DYNAMODB_BATCH_WRITE_LIMIT = 25
const DYNAMO_KEY_ALIAS = '#k'
const DYNAMO_VALUE_ALIAS = '#v'
const MS_PER_SECOND = 1_000

export class DynamoDBStorage implements IStorage {
  private client: DynamoDBClient
  private cmds: DynamoCommands
  private readonly table: string
  private readonly keyAttr: string
  private readonly valueAttr: string
  private readonly ttlAttr: string

  constructor(opts: DynamoDBStorageOptions) {
    const sdk = requireOptional('@aws-sdk/client-dynamodb') as typeof import('@aws-sdk/client-dynamodb')
    this.cmds = sdk
    this.client = opts.client ?? new sdk.DynamoDBClient({ region: opts.region, ...opts.config })
    this.table = opts.tableName
    this.keyAttr = opts.keyAttribute ?? DEFAULT_KEY_ATTRIBUTE
    this.valueAttr = opts.valueAttribute ?? DEFAULT_VALUE_ATTRIBUTE
    this.ttlAttr = opts.ttlAttribute ?? DEFAULT_TTL_ATTRIBUTE
  }

  async get(key: string): Promise<CacheEntry | null> {
    const result = await this.client.send(
      new this.cmds.GetItemCommand({
        TableName: this.table,
        Key: { [this.keyAttr]: { S: key } },
      }),
    )

    const item = result.Item
    if (!item || !item[this.valueAttr]?.S) return null

    // a corrupted value is a miss, as in entries(), not an error on every lookup of that key
    const entry = parseEntry(item[this.valueAttr].S!)
    if (!entry) return null
    // DynamoDB TTL cleanup is eventual — check against millisecond-precise expiresAt
    // (the ttl attribute is seconds-rounded, so it can expire entries up to 999ms early)
    if (entry.expiresAt !== null && Date.now() > entry.expiresAt) return null
    if (entry.type !== ENTRY_TYPE_FULL && entry.type !== ENTRY_TYPE_STREAM) return null
    return entry
  }

  async set(key: string, entry: CacheEntry): Promise<void> {
    const item: Record<string, AttributeValue> = {
      [this.keyAttr]: { S: key },
      [this.valueAttr]: { S: JSON.stringify(entry) },
    }

    // DynamoDB TTL uses Unix seconds
    if (entry.expiresAt !== null) {
      item[this.ttlAttr] = { N: String(Math.floor(entry.expiresAt / MS_PER_SECOND)) }
    }

    await this.client.send(new this.cmds.PutItemCommand({ TableName: this.table, Item: item }))
  }

  async delete(key: string): Promise<void> {
    await this.client.send(
      new this.cmds.DeleteItemCommand({
        TableName: this.table,
        Key: { [this.keyAttr]: { S: key } },
      }),
    )
  }

  async *entries(): AsyncIterable<CacheEntry> {
    let lastKey: Record<string, AttributeValue> | undefined

    do {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result: any = await this.client.send(new this.cmds.ScanCommand({
        TableName: this.table,
        ProjectionExpression: DYNAMO_VALUE_ALIAS,
        ExpressionAttributeNames: { [DYNAMO_VALUE_ALIAS]: this.valueAttr },
        ExclusiveStartKey: lastKey,
      }))

      const now = Date.now()
      for (const item of (result.Items ?? []) as Record<string, AttributeValue>[]) {
        const raw = item[this.valueAttr]?.S
        const entry = raw ? parseEntry(raw) : null
        if (entry && isLiveEntry(entry, now)) yield entry
      }

      lastKey = result.LastEvaluatedKey as Record<string, AttributeValue> | undefined
    } while (lastKey !== undefined)
  }

  async clear(): Promise<void> {
    let lastKey: Record<string, AttributeValue> | undefined

    do {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result: any = await this.client.send(new this.cmds.ScanCommand({
        TableName: this.table,
        ProjectionExpression: DYNAMO_KEY_ALIAS,
        ExpressionAttributeNames: { [DYNAMO_KEY_ALIAS]: this.keyAttr },
        ExclusiveStartKey: lastKey,
      }))

      const items: Record<string, AttributeValue>[] = result.Items ?? []
      for (let i = 0; i < items.length; i += DYNAMODB_BATCH_WRITE_LIMIT) {
        let requestItems = items.slice(i, i + DYNAMODB_BATCH_WRITE_LIMIT).map(item => ({
          DeleteRequest: { Key: { [this.keyAttr]: item[this.keyAttr] } },
        }))
        // Retry until DynamoDB has processed every item (capacity throttle can leave UnprocessedItems)
        while (requestItems.length > 0) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const batchResult: any = await this.client.send(
            new this.cmds.BatchWriteItemCommand({ RequestItems: { [this.table]: requestItems } }),
          )
          requestItems = batchResult.UnprocessedItems?.[this.table] ?? []
        }
      }

      lastKey = result.LastEvaluatedKey as Record<string, AttributeValue> | undefined
    } while (lastKey !== undefined)
  }
}
