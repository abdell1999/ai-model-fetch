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
