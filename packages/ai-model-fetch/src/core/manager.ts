import { collect } from '../stores/cache'
import { checkOpfsNames, opfsFileName, opfsModelPath } from '../stores/opfs'
import type { DownloadBody, ModelFile, ModelProgress, ModelSpec, ModelStore } from '../types'
import { downloadChunks } from './download'
import { createProgressTracker, createThrottle } from './progress'

export interface ModelManagerOptions<R> {
  store: ModelStore<R>
  /** Milliseconds without data before a download gives up. `0` disables it. Defaults to 30 s. */
  stallMs?: number
  fetch?: typeof fetch
  /** Merged over `{ credentials: 'omit' }` for every request. */
  init?: RequestInit
}

export interface InstallOptions {
  signal?: AbortSignal
  onProgress?: (p: ModelProgress) => void
}

export interface ModelManager<R> {
  isInstalled(model: ModelSpec): Promise<boolean>
  install(model: ModelSpec, opts?: InstallOptions): Promise<void>
  read(model: ModelSpec, file: ModelFile): Promise<R | null>
  remove(model: ModelSpec): Promise<void>
  clear(): Promise<void>
  info(model: ModelSpec): Promise<{ installed: boolean; bytes: number; missing: ModelFile[] }>
}

export interface FetchModelFileOptions<R = Uint8Array | Blob> {
  /** Where to keep the file. Without one the file is returned as bytes and not kept. */
  store?: ModelStore<R>
  /** Required with an OPFS store (files live under the model's folder); ignored by the cache store. */
  modelId?: string
  signal?: AbortSignal
  stallMs?: number
  fetch?: typeof fetch
  init?: RequestInit
  onProgress?: (loaded: number, total: number | null) => void
}

function abortError(message = 'Install cancelled'): DOMException {
  return new DOMException(message, 'AbortError')
}

interface CountedBody extends DownloadBody {
  /** Releases the download if the store did not read it to the end (or at all). Safe to call twice. */
  release(): Promise<void>
}

/** Passes `body` through, calling `onChunk` with the running byte count. Errors are rethrown. */
function counted(body: DownloadBody, onChunk: (loaded: number) => void): CountedBody {
  let inner: AsyncIterator<Uint8Array> | undefined
  let finished = false
  const open = () => (inner ??= body.chunks[Symbol.asyncIterator]())
  const release = async () => {
    if (finished) return
    finished = true
    await open().return?.()
  }
  let loaded = 0
  const iterator: AsyncIterableIterator<Uint8Array> = {
    async next() {
      let r: IteratorResult<Uint8Array>
      try {
        r = await open().next()
      } catch (error) {
        finished = true
        throw error
      }
      if (r.done) {
        finished = true
        return r
      }
      loaded += r.value.byteLength
      try {
        onChunk(loaded)
      } catch (error) {
        // A for-await loop does not call return() when next() throws: close the download here.
        await release().catch(() => {})
        throw error
      }
      return r
    },
    async return() {
      await release()
      return { done: true, value: undefined }
    },
    [Symbol.asyncIterator]() {
      return this
    },
  }
  let iterated = false
  return {
    total: body.total,
    chunks: {
      [Symbol.asyncIterator]() {
        if (iterated) throw new TypeError('A download can only be iterated once')
        iterated = true
        return iterator
      },
    },
    release,
  }
}

/** Downloads `file` and hands it to `write`; the download is always released afterwards (a no-op once read to the end). */
async function downloadInto<R>(
  file: ModelFile,
  opts: { fetch?: typeof fetch; init?: RequestInit; signal?: AbortSignal; stallMs?: number },
  onChunk: (loaded: number, total: number | null) => void,
  write: (body: DownloadBody) => Promise<R>,
): Promise<{ result: R; size: number }> {
  const body = await downloadChunks(file, opts)
  let size = 0
  const wrapped = counted(body, (loaded) => {
    size = loaded
    onChunk(loaded, body.total)
  })
  try {
    const result = await write(wrapped)
    return { result, size }
  } finally {
    await wrapped.release().catch(() => {})
  }
}

interface Flight {
  promise: Promise<void>
  controller: AbortController
  /** Callers still waiting that could abort; a caller without a signal counts forever. */
  waiting: number
  listeners: Set<(p: ModelProgress) => void>
  last: ModelProgress | null
  /** `promise`, settled either way. */
  settled: Promise<void>
}

export function createModelManager<R>(opts: ModelManagerOptions<R>): ModelManager<R> {
  const { store } = opts
  const inFlight = new Map<string, Flight>()
  /**
   * Work on a model that a new install must wait for: runs whose callers all aborted or that
   * `remove` cancelled, still winding down, and `remove` itself. Settles either way.
   */
  const draining = new Map<string, Promise<void>>()
  /** A running `clear()`, settled either way; every new install waits for it. */
  let clearing: Promise<void> | undefined

  /** Makes new installs of `id` wait for `op`. */
  function hold(id: string, op: Promise<unknown>): void {
    const settled = op.then(() => {}, () => {})
    draining.set(id, settled)
    void settled.then(() => {
      if (draining.get(id) === settled) draining.delete(id)
    })
  }

  async function run(model: ModelSpec, signal: AbortSignal, emit: (p: ModelProgress) => void): Promise<void> {
    const check = () => {
      if (signal.aborted) throw abortError()
    }
    await Promise.all([draining.get(model.id), clearing])
    check()
    // In an installed model, a file without `bytes` cannot be checked, so it is trusted rather
    // than downloaded again: reinstalling offline must not unmark a working model. Files with
    // `bytes` are still checked, and a damaged one is downloaded again.
    const complete = await store.isComplete(model)
    check()
    const plan: { file: ModelFile; cached: boolean }[] = []
    for (const file of model.files) {
      const cached = (complete && file.bytes === undefined) || (await store.has(model.id, file))
      plan.push({ file, cached })
      check()
    }
    const tracker = createProgressTracker(plan, emit)
    for (const { file, cached } of plan) {
      check()
      if (cached) {
        tracker.fileDone(file, file.bytes ?? 0)
        continue
      }
      const { size } = await downloadInto(
        file,
        { fetch: opts.fetch, init: opts.init, signal, stallMs: opts.stallMs },
        (loaded) => tracker.onBytes(file, loaded),
        (body) => store.write(model.id, file, body),
      )
      tracker.fileDone(file, size)
    }
    check()
    await store.markComplete(model)
    tracker.done()
  }

  function start(model: ModelSpec): Flight {
    const flight: Flight = {
      promise: undefined as unknown as Promise<void>,
      controller: new AbortController(),
      waiting: 0,
      listeners: new Set(),
      last: null,
      settled: undefined as unknown as Promise<void>,
    }
    const emit = (p: ModelProgress) => {
      flight.last = p
      for (const listener of flight.listeners) {
        try {
          listener(p)
        } catch (error) {
          // One caller's broken callback must not fail the download the others share.
          console.error('ai-model-fetch: onProgress threw', error)
        }
      }
    }
    flight.promise = run(model, flight.controller.signal, emit)
    // Every caller gets its own promise, so this one may have nobody left to handle it.
    flight.settled = flight.promise.then(() => {}, () => {})
    void flight.settled.then(() => {
      if (inFlight.get(model.id) === flight) inFlight.delete(model.id)
      if (draining.get(model.id) === flight.settled) draining.delete(model.id)
    })
    inFlight.set(model.id, flight)
    return flight
  }

  function abandon(id: string, flight: Flight): void {
    flight.controller.abort()
    if (inFlight.get(id) !== flight) return
    inFlight.delete(id)
    draining.set(id, flight.settled)
  }

  function install(model: ModelSpec, callOpts: InstallOptions = {}): Promise<void> {
    const { signal, onProgress } = callOpts
    if (signal?.aborted) return Promise.reject(abortError())
    try {
      if (store.check) store.check(model)
      else if (store.kind === 'opfs') checkOpfsNames(model)
    } catch (error) {
      return Promise.reject(error)
    }
    const flight = inFlight.get(model.id) ?? start(model)
    flight.waiting++
    // One wrapper per call: two callers passing the same function each keep their own registration.
    const listener = onProgress ? (p: ModelProgress) => onProgress(p) : undefined
    if (listener) {
      flight.listeners.add(listener)
      if (flight.last) {
        try { listener(flight.last) } catch (error) { console.error('ai-model-fetch: onProgress threw', error) }
      }
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const finish = () => {
        settled = true
        signal?.removeEventListener('abort', onAbort)
        if (listener) flight.listeners.delete(listener)
      }
      const onAbort = () => {
        if (settled) return
        finish()
        flight.waiting--
        if (flight.waiting === 0) abandon(model.id, flight)
        reject(abortError())
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      // Once `remove` or `clear` cancelled the run, every caller still attached gets an AbortError.
      const cancelled = () => flight.controller.signal.aborted
      flight.promise.then(
        () => { if (!settled) { finish(); if (cancelled()) reject(abortError()); else resolve() } },
        (error) => { if (!settled) { finish(); reject(cancelled() ? abortError() : error) } },
      )
    })
  }

  return {
    isInstalled: (model) => store.isComplete(model),
    install,
    read: (model, file) => store.read(model.id, file),
    remove(model) {
      // Cancels the model's install, waits for it (and for any earlier removal) to settle, then
      // removes. New installs of the model wait for the removal.
      const flight = inFlight.get(model.id)
      if (flight) abandon(model.id, flight)
      const before = draining.get(model.id)
      const op = (async () => {
        await before
        await store.remove(model)
      })()
      hold(model.id, op)
      return op
    },
    clear() {
      for (const [id, flight] of [...inFlight]) abandon(id, flight)
      const before = [...draining.values(), clearing]
      const op = (async () => {
        await Promise.all(before)
        await store.clear()
      })()
      const settled = op.then(() => {}, () => {})
      clearing = settled
      void settled.then(() => {
        if (clearing === settled) clearing = undefined
      })
      return op
    },
    async info(model) {
      const missing: ModelFile[] = []
      for (const file of model.files) if (!(await store.has(model.id, file))) missing.push(file)
      return {
        installed: await store.isComplete(model),
        bytes: model.files.reduce((sum, f) => sum + (f.bytes ?? 0), 0),
        missing,
      }
    },
  }
}

/**
 * Downloads one file. Without a store it returns the bytes. With one, a file already kept is
 * read back without network access; otherwise it is downloaded, kept and returned.
 * `onProgress` fires at once, then at most every 250 ms, and always last with `loaded === total`.
 */
export function fetchModelFile(file: ModelFile, opts?: FetchModelFileOptions<never> & { store?: undefined }): Promise<Uint8Array>
export function fetchModelFile<R extends Uint8Array | Blob>(file: ModelFile, opts: FetchModelFileOptions<R> & { store: ModelStore<R> }): Promise<R>
export function fetchModelFile(file: ModelFile, opts?: FetchModelFileOptions): Promise<Uint8Array | Blob>
export function fetchModelFile(file: ModelFile, opts: FetchModelFileOptions = {}): Promise<Uint8Array | Blob> {
  return fetchModelFileWith(file, opts)
}

/** `fetchModelFile` with an injectable clock for the progress throttle. Internal. */
export async function fetchModelFileWith(
  file: ModelFile,
  opts: FetchModelFileOptions = {},
  now: () => number = () => Date.now(),
): Promise<Uint8Array | Blob> {
  const { store, signal, onProgress } = opts
  if (store?.kind === 'opfs' && !opts.modelId) {
    throw new TypeError('fetchModelFile: an OPFS store needs a modelId to know which folder the file goes in')
  }
  // Same checks the store makes on write, but before any network access.
  if (store?.check) store.check({ id: opts.modelId ?? '', files: [file] })
  else if (store?.kind === 'opfs') {
    opfsModelPath(opts.modelId!)
    opfsFileName(file)
  }
  if (signal?.aborted) throw abortError('Download cancelled')
  const modelId = opts.modelId ?? ''

  if (store && (await store.has(modelId, file))) {
    const hit = await store.read(modelId, file)
    if (hit !== null) {
      const size = hit instanceof Blob ? hit.size : hit.byteLength
      onProgress?.(size, size)
      return hit
    }
  }

  const allow = createThrottle(now)
  let last = null as [number, number | null] | null
  const report = (loaded: number, total: number | null, force: boolean) => {
    if (!onProgress || !allow(force)) return
    last = [loaded, total]
    onProgress(loaded, total)
  }
  const { result, size } = await downloadInto(
    file,
    { fetch: opts.fetch, init: opts.init, signal, stallMs: opts.stallMs },
    (loaded, total) => report(loaded, total, false),
    (body) => (store ? store.write(modelId, file, body) : collect(body)),
  )
  // The final event always goes out, with the real size as total (it is known now).
  if (!last || last[0] !== size || last[1] !== size) report(size, size, true)
  return result
}
