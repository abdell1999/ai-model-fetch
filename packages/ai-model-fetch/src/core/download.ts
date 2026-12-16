import { DownloadStalledError, HttpError, IntegrityError, SizeMismatchError } from '../errors'
import type { DownloadBody, ModelFile } from '../types'
import { createSha256 } from './sha256'

export interface DownloadOptions {
  /** `fetch` a usar. Por defecto el global. */
  fetch?: typeof fetch
  /** Se mezcla encima de `{ credentials: 'omit' }`. Su `signal` también cancela la descarga. */
  init?: RequestInit
  signal?: AbortSignal
  /** Milisegundos sin datos antes de rendirse. `0` lo desactiva. Por defecto 30 s. */
  stallMs?: number
}

const DEFAULT_STALL_MS = 30_000

function abortError(message = 'Download cancelled'): DOMException {
  return new DOMException(message, 'AbortError')
}

function contentLength(response: Response): number | null {
  const raw = response.headers.get('content-length')
  if (raw === null || raw.trim() === '') return null
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : null
}

/**
 * Pide `file.url` y devuelve sus trozos validados. La promesa se resuelve al llegar
 * las cabeceras. La parada (`stallMs`) cuenta solo mientras se espera algo de la red:
 * las cabeceras o una lectura pendiente; si el consumidor tarda en pedir el siguiente
 * trozo, no corre. Cancelar o pararse rechaza al momento la espera pendiente y después
 * cancela el lector y aborta el `fetch`. `chunks` se recorre una sola vez.
 */
export async function downloadChunks(file: ModelFile, opts: DownloadOptions = {}): Promise<DownloadBody> {
  const { url } = file
  const stallMs = opts.stallMs ?? DEFAULT_STALL_MS
  const signals = [opts.signal, opts.init?.signal ?? undefined].filter((s): s is AbortSignal => s !== undefined)
  if (signals.some((s) => s.aborted)) throw abortError()

  const controller = new AbortController()
  let response: Response | undefined
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let failure: { error: unknown } | null = null
  let disposed = false
  let fail!: (error: unknown) => void
  const failed = new Promise<never>((_, reject) => {
    fail = reject
  })
  failed.catch(() => {})

  const onAbort = () => stop(abortError())

  function dispose(): void {
    clearTimeout(timer)
    timer = undefined
    if (disposed) return
    disposed = true
    for (const s of signals) s.removeEventListener('abort', onAbort)
  }

  /** Corta la descarga: primero rechaza la espera pendiente, luego cancela lector y fetch. */
  function stop(error: unknown): void {
    if (failure) return
    failure = { error }
    fail(error)
    dispose()
    const body = response?.body
    if (reader) reader.cancel(error).catch(() => {})
    else if (body && !body.locked) body.cancel(error).catch(() => {})
    controller.abort()
  }

  /** El error con el que se cortó la descarga, si lo hubo; si no, `error`. */
  function settle(error: unknown): unknown {
    stop(error)
    return failure ? failure.error : error
  }

  /** Espera `promise` con el temporizador de parada armado; gana el fallo si llega antes. */
  async function race<T>(promise: Promise<T>): Promise<T> {
    promise.catch(() => {})
    if (failure) throw failure.error
    if (stallMs > 0) timer = setTimeout(() => stop(new DownloadStalledError(url, stallMs)), stallMs)
    try {
      return await Promise.race([failed, promise])
    } finally {
      clearTimeout(timer)
      timer = undefined
    }
  }

  for (const s of signals) s.addEventListener('abort', onAbort, { once: true })

  let res: Response
  try {
    const doFetch = opts.fetch ?? globalThis.fetch
    res = await race(doFetch(url, { credentials: 'omit', ...opts.init, signal: controller.signal }))
    response = res
    if (!res.ok) throw new HttpError(url, res.status)
  } catch (error) {
    throw settle(error)
  }

  const total = file.bytes ?? contentLength(res)
  const expected = file.bytes
  const hash = file.sha256 ? createSha256() : null
  let received = 0

  function take(chunk: Uint8Array): void {
    received += chunk.byteLength
    if (expected !== undefined && received > expected) throw new SizeMismatchError(url, expected, received)
    hash?.update(chunk)
  }

  async function* read(): AsyncGenerator<Uint8Array, void, undefined> {
    try {
      const body = res.body
      if (body) {
        reader = body.getReader()
        for (;;) {
          const { done, value } = await race(reader.read())
          if (done) break
          if (!value || value.byteLength === 0) continue
          take(value)
          yield value
        }
      } else {
        const data = new Uint8Array(await race(res.arrayBuffer()))
        take(data)
        if (data.byteLength > 0) yield data
      }
      if (failure) throw failure.error
      if (expected !== undefined && received !== expected) throw new SizeMismatchError(url, expected, received)
      if (hash && file.sha256 && hash.digestHex() !== file.sha256.toLowerCase()) throw new IntegrityError(url)
    } catch (error) {
      throw settle(error)
    } finally {
      dispose()
    }
  }

  const gen = read()
  let iterated = false
  let finished = false

  const iterator: AsyncIterableIterator<Uint8Array> = {
    async next() {
      try {
        const r = await gen.next()
        if (r.done) finished = true
        return r
      } catch (error) {
        finished = true
        throw error
      }
    },
    // Salida anticipada (`break` o error del consumidor): cortar la red y limpiar.
    // Un generador que no ha empezado no ejecuta su `finally`, así que se corta aquí.
    async return() {
      if (!finished) stop(abortError('Download iteration ended early'))
      finished = true
      await gen.return(undefined).catch(() => {})
      return { done: true, value: undefined }
    },
    async throw(error?: unknown) {
      if (!finished) stop(error)
      finished = true
      return gen.throw(error)
    },
    [Symbol.asyncIterator]() {
      return this
    },
  }

  return {
    total,
    chunks: {
      [Symbol.asyncIterator]() {
        if (iterated) throw new TypeError(`The download of ${url} can only be iterated once`)
        iterated = true
        return iterator
      },
    },
  }
}
