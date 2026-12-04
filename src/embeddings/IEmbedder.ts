export interface IEmbedder {
  readonly dimensions: number
  // Returns null when the text can't be embedded faithfully — e.g. it is longer than the
  // model's input limit and would be truncated. The request is then cached by exact match only.
  embed(text: string): Promise<number[] | null>
}
