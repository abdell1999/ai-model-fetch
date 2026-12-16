export interface ModelFile { url: string; bytes?: number; sha256?: string; key?: string }
export interface ModelSpec { id: string; files: readonly ModelFile[] }
export interface ModelProgress { loaded: number; total: number; received: number; toReceive: number; file: ModelFile }

export interface DownloadBody {
  /** Tamaño esperado: file.bytes, si no Content-Length, si no null. */
  total: number | null
  /** Trozos validados. Lanza al final (antes de `done`) si el tamaño o el sha256 no cuadran. */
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
  /** Guardado y válido según la comprobación barata (ver Tareas 4 y 5). */
  has(modelId: string, file: ModelFile): Promise<boolean>
  isComplete(model: ModelSpec): Promise<boolean>
  /** Consume `body`; devuelve el contenido (guardado o no, si no hay almacenamiento). Si `body` lanza, no deja nada guardado de ese fichero. */
  write(modelId: string, file: ModelFile, body: DownloadBody): Promise<R>
  markComplete(model: ModelSpec): Promise<void>
  read(modelId: string, file: ModelFile): Promise<R | null>
  remove(model: ModelSpec): Promise<void>
  clear(): Promise<void>
}
