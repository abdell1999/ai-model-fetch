export interface ModelFile { url: string; bytes?: number; sha256?: string; key?: string }
export interface ModelSpec { id: string; files: readonly ModelFile[] }
export interface ModelProgress { loaded: number; total: number; received: number; toReceive: number; file: ModelFile }

export interface DownloadBody {
  /** Expected size: `file.bytes`, else `Content-Length`, else `null`. */
  total: number | null
  /** Validated chunks. Throws at the end (before `done`) if the size or sha256 does not match. */
  chunks: AsyncIterable<Uint8Array>
}

export interface ModelStore<R> {
  /**
   * How the store lays files out, which tells the manager what to check before downloading.
   * `'opfs'` stores need a `modelId` and keep each model in its own folder, so two files of a
   * model must not share a file name. `'cache'` stores key each file by its URL, or by `key`.
   * A custom store picks the value that matches how it behaves.
   */
  readonly kind: 'cache' | 'opfs'
  /**
   * Optional. Throws (usually a `TypeError`) when `model` cannot be stored as described, for
   * example two files that would share a name. Called before any network access, after the
   * built-in checks for `'opfs'` stores. `fetchModelFile` passes a model with the single file,
   * and an empty `id` when it got no `modelId`.
   */
  check?(model: ModelSpec): void
  /** Stored and valid according to the cheap check (size, no hashing). */
  has(modelId: string, file: ModelFile): Promise<boolean>
  isComplete(model: ModelSpec): Promise<boolean>
  /** Consumes `body` and returns the content (kept, or not kept when there is no storage). If `body` throws, nothing is stored for that file. */
  write(modelId: string, file: ModelFile, body: DownloadBody): Promise<R>
  markComplete(model: ModelSpec): Promise<void>
  read(modelId: string, file: ModelFile): Promise<R | null>
  remove(model: ModelSpec): Promise<void>
  clear(): Promise<void>
}
