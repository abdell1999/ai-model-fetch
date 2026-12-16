import { describe, expect, it, vi } from 'vitest'
import { createModelManager, fetchModelFile, fetchModelFileWith } from '../src/core/manager'
import { cacheStore } from '../src/stores/cache'
import { opfsStore } from '../src/stores/opfs'
import { HttpError } from '../src/errors'
import * as api from '../src/index'
import type { ModelFile, ModelProgress, ModelSpec, ModelStore } from '../src/types'
import { fakeFetch, type FakeRoute } from './fakes/fetch'
import { fakeCaches } from './fakes/caches'
import { fakeOpfs } from './fakes/opfs'

const BASE = 'https://example.invalid/m'
const bytesOf = (n: number, fill: number) => new Uint8Array(n).fill(fill)

const a: ModelFile = { url: `${BASE}/a.bin`, bytes: 10 }
const b: ModelFile = { url: `${BASE}/b.bin`, bytes: 20 }
const c: ModelFile = { url: `${BASE}/c.bin`, bytes: 30 }
const model: ModelSpec = { id: 'tiny', files: [a, b, c] }

function routes(): Record<string, FakeRoute> {
  return {
    [a.url]: { body: bytesOf(10, 1), chunkSize: 4 },
    [b.url]: { body: bytesOf(20, 2), chunkSize: 4 },
    [c.url]: { body: bytesOf(30, 3), chunkSize: 4 },
  }
}

const toBytes = async (r: Uint8Array | Blob | null) =>
  r === null ? null : r instanceof Blob ? new Uint8Array(await r.arrayBuffer()) : r

interface Harness {
  store: ModelStore<Uint8Array | Blob>
  /** Plants a stored copy of `file` with these bytes, as an earlier install would have. */
  seed(file: ModelFile, bytes: Uint8Array): void
  /** Whatever is stored for `file`, whether or not the model is complete. */
  stored(file: ModelFile): string[]
}

const stores: [string, () => Harness][] = [
  ['cache', () => {
    const caches = fakeCaches()
    return {
      store: cacheStore('models', { caches }),
      seed: (file, bytes) => caches.seed('models', file.url, bytes),
      stored: (file) => caches.urls('models').filter((u) => u === file.url),
    }
  }],
  ['opfs', () => {
    const fs = fakeOpfs()
    const name = (file: ModelFile) => `models/${model.id}/${file.url.split('/').pop()}`
    return {
      store: opfsStore('models', { getDirectory: fs.getDirectory }),
      seed: (file, bytes) => fs.seed(name(file), bytes),
      stored: (file) => Object.keys(fs.tree()).filter((p) => p === name(file)),
    }
  }],
]

/** Holds the request for b.bin until `release()`, so callers can abort while it waits. */
function gatedSetup() {
  const f = fakeFetch(routes())
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let bSignal: AbortSignal | undefined
  const gated = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === b.url) {
      bSignal = init?.signal ?? undefined
      await gate
    }
    return f(input, init)
  }) as typeof fetch
  const manager = createModelManager({ store: cacheStore('models', { caches: fakeCaches() }), fetch: gated })
  const waiting = () => vi.waitFor(() => expect(bSignal).toBeDefined()).then(() => bSignal!)
  return { f, manager, release, waiting }
}

const callsTo = (f: ReturnType<typeof fakeFetch>, file: ModelFile) => f.calls.filter((x) => x.url === file.url).length

describe.each(stores)('createModelManager with %s', (_kind, make) => {
  it('downloads every file in order, marks the model complete and reads it back', async () => {
    const { store } = make()
    const markComplete = vi.spyOn(store, 'markComplete')
    const write = vi.spyOn(store, 'write')
    const f = fakeFetch(routes())
    const manager = createModelManager({ store, fetch: f })
    expect(await manager.isInstalled(model)).toBe(false)

    await manager.install(model)

    expect(f.calls.map((x) => x.url)).toEqual([a.url, b.url, c.url])
    expect(write.mock.calls.map((x) => x[1])).toEqual([a, b, c])
    expect(markComplete).toHaveBeenCalledTimes(1)
    expect(markComplete.mock.invocationCallOrder[0]).toBeGreaterThan(write.mock.invocationCallOrder[2])
    expect(await manager.isInstalled(model)).toBe(true)
    expect([...(await toBytes(await manager.read(model, b)))!]).toEqual([...bytesOf(20, 2)])
  })

  it('after a failure on the third file, the retry downloads only the third', async () => {
    const { store } = make()
    const r = routes()
    r[c.url] = { body: new Uint8Array(0), status: 500 }
    const f = fakeFetch(r)
    const manager = createModelManager({ store, fetch: f })

    await expect(manager.install(model)).rejects.toBeInstanceOf(HttpError)
    expect(await manager.isInstalled(model)).toBe(false)

    r[c.url] = routes()[c.url]
    await manager.install(model)
    expect([callsTo(f, a), callsTo(f, b), callsTo(f, c)]).toEqual([1, 1, 2])
    expect(await manager.isInstalled(model)).toBe(true)
  })

  it('downloads only what is missing or the wrong size; received/toReceive leave stored files out', async () => {
    const h = make()
    h.seed(a, bytesOf(10, 1))
    h.seed(b, bytesOf(7, 9)) // stored with the wrong length
    h.seed(c, bytesOf(30, 3))
    const f = fakeFetch(routes())
    const manager = createModelManager({ store: h.store, fetch: f })
    const events: ModelProgress[] = []

    await manager.install(model, { onProgress: (p) => events.push(p) })

    expect(f.calls.map((x) => x.url)).toEqual([b.url])
    for (const e of events) {
      expect(e.toReceive).toBe(20)
      expect(e.total).toBeGreaterThanOrEqual(e.loaded)
    }
    expect(events.at(-1)).toMatchObject({ loaded: 60, total: 60, received: 20, toReceive: 20, file: c })
    expect([...(await toBytes(await manager.read(model, b)))!]).toEqual([...bytesOf(20, 2)])
  })

  it('shares one download between two concurrent installs of the same model', async () => {
    const { store } = make()
    const f = fakeFetch(routes())
    const manager = createModelManager({ store, fetch: f })
    const seen1: ModelProgress[] = []
    const seen2: ModelProgress[] = []

    const p1 = manager.install(model, { onProgress: (p) => seen1.push(p) })
    const p2 = manager.install(model, { onProgress: (p) => seen2.push(p) })
    await expect(Promise.all([p1, p2])).resolves.toEqual([undefined, undefined])

    expect(f.calls.map((x) => x.url)).toEqual([a.url, b.url, c.url])
    expect(seen1.at(-1)).toMatchObject({ loaded: 60, total: 60 })
    expect(seen2.at(-1)).toMatchObject({ loaded: 60, total: 60 })

    await manager.install(model)
    expect(f.calls).toHaveLength(3)
  })

  it('cancelling midway rejects with AbortError and leaves the model not installed', async () => {
    const h = make()
    const r = routes()
    r[b.url] = { ...r[b.url], hangAfter: 4 }
    const f = fakeFetch(r)
    const manager = createModelManager({ store: h.store, fetch: f })
    const ctrl = new AbortController()

    const p = manager.install(model, { signal: ctrl.signal })
    await vi.waitFor(() => expect(f.calls.find((x) => x.url === b.url)?.bytesSent).toBeGreaterThan(0))
    ctrl.abort()

    await expect(p).rejects.toMatchObject({ name: 'AbortError' })
    expect(await manager.isInstalled(model)).toBe(false)
    expect(h.stored(b)).toEqual([])
    expect(callsTo(f, c)).toBe(0)
  })

  it('info lists the missing files and adds up the declared bytes', async () => {
    const h = make()
    h.seed(a, bytesOf(10, 1))
    const manager = createModelManager({ store: h.store, fetch: fakeFetch(routes()) })
    const withUnknown: ModelSpec = { id: model.id, files: [a, b, { url: `${BASE}/d.bin` }] }
    expect(await manager.info(withUnknown)).toEqual({ installed: false, bytes: 30, missing: [b, withUnknown.files[2]] })
    await manager.install(model)
    expect(await manager.info(model)).toEqual({ installed: true, bytes: 60, missing: [] })
  })

  it('remove and clear delegate to the store', async () => {
    const { store } = make()
    const manager = createModelManager({ store, fetch: fakeFetch(routes()) })
    await manager.install(model)
    await manager.remove(model)
    expect(await manager.isInstalled(model)).toBe(false)
    await manager.install(model)
    await manager.clear()
    expect(await manager.isInstalled(model)).toBe(false)
  })
})

describe('createModelManager cancellation with shared installs', () => {
  const setup = gatedSetup

  it('a caller that aborts rejects at once while the other keeps the download going', async () => {
    const { f, manager, release, waiting } = setup()
    const ctrl = new AbortController()
    const p1 = manager.install(model, { signal: ctrl.signal })
    const p2 = manager.install(model)
    const signal = await waiting()
    ctrl.abort()
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' })
    expect(signal.aborted).toBe(false)
    release()
    await expect(p2).resolves.toBeUndefined()
    expect(await manager.isInstalled(model)).toBe(true)
    expect(f.calls.map((x) => x.url)).toEqual([a.url, b.url, c.url])
  })

  it('cancels the download only when every caller with a signal has aborted', async () => {
    const { manager, waiting } = setup()
    const c1 = new AbortController()
    const c2 = new AbortController()
    const p1 = manager.install(model, { signal: c1.signal })
    const p2 = manager.install(model, { signal: c2.signal })
    const signal = await waiting()
    c1.abort()
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' })
    expect(signal.aborted).toBe(false)
    c2.abort()
    await expect(p2).rejects.toMatchObject({ name: 'AbortError' })
    expect(signal.aborted).toBe(true)
    expect(await manager.isInstalled(model)).toBe(false)
  })

  it('an install after every caller aborted starts a fresh download', async () => {
    const { f, manager, release, waiting } = setup()
    const ctrl = new AbortController()
    const p1 = manager.install(model, { signal: ctrl.signal })
    await waiting()
    ctrl.abort()
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' })
    release()
    await manager.install(model)
    expect(await manager.isInstalled(model)).toBe(true)
    // a.bin was kept by the first run; its b.bin request went out already cancelled.
    expect([callsTo(f, a), callsTo(f, b), callsTo(f, c)]).toEqual([1, 2, 1])
    const [first, second] = f.calls.filter((x) => x.url === b.url)
    expect((first.init?.signal as AbortSignal).aborted).toBe(true)
    expect((second.init?.signal as AbortSignal).aborted).toBe(false)
  })

  it('a signal that is already aborted rejects without touching the network', async () => {
    const { f, manager } = setup()
    const ctrl = new AbortController()
    ctrl.abort()
    await expect(manager.install(model, { signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(f.calls).toHaveLength(0)
  })
})

describe('createModelManager progress', () => {
  it('never reports total below loaded and ends at loaded === total', async () => {
    const r = routes()
    // Unknown size in the spec, and a wrong Content-Length.
    const d: ModelFile = { url: `${BASE}/d.bin` }
    r[d.url] = { body: bytesOf(40, 4), chunkSize: 4, contentLength: null }
    const spec: ModelSpec = { id: 'p', files: [a, d, c] }
    const manager = createModelManager({ store: cacheStore('models', { caches: fakeCaches() }), fetch: fakeFetch(r) })
    const events: ModelProgress[] = []
    await manager.install(spec, { onProgress: (p) => events.push(p) })
    expect(events.length).toBeGreaterThan(0)
    for (const e of events) expect(e.total).toBeGreaterThanOrEqual(e.loaded)
    expect(events.at(-1)).toMatchObject({ loaded: 80, total: 80, received: 80, file: c })
  })

  it('ends at loaded === total when every size is known', async () => {
    const manager = createModelManager({ store: cacheStore('models', { caches: fakeCaches() }), fetch: fakeFetch(routes()) })
    const events: ModelProgress[] = []
    await manager.install(model, { onProgress: (p) => events.push(p) })
    expect(events.at(-1)).toMatchObject({ loaded: 60, total: 60, received: 60, toReceive: 60, file: c })
  })

  it('two concurrent callers passing the same onProgress each keep their registration', async () => {
    const { manager, release, waiting } = gatedSetup()
    const events: ModelProgress[] = []
    const shared = (p: ModelProgress) => events.push(p)
    const ctrl = new AbortController()
    const p1 = manager.install(model, { signal: ctrl.signal, onProgress: shared })
    const p2 = manager.install(model, { onProgress: shared })
    await waiting()
    const before = events.length
    ctrl.abort() // the first caller leaves; the second still listens with the same function
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' })
    release()
    await p2
    expect(events.length).toBeGreaterThan(before)
    expect(events.at(-1)).toMatchObject({ loaded: 60, total: 60, file: c })
  })

  it('a throwing onProgress does not break the download', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const manager = createModelManager({ store: cacheStore('models', { caches: fakeCaches() }), fetch: fakeFetch(routes()) })
    await manager.install(model, { onProgress: () => { throw new Error('boom') } })
    expect(await manager.isInstalled(model)).toBe(true)
    expect(errors).toHaveBeenCalled()
    errors.mockRestore()
  })
})

describe('fetchModelFile', () => {
  it('without a store downloads into a Uint8Array and reports progress', async () => {
    const f = fakeFetch(routes())
    const seen: [number, number | null][] = []
    const out = await fetchModelFile(b, { fetch: f, onProgress: (l, t) => seen.push([l, t]) })
    expect(out).toBeInstanceOf(Uint8Array)
    expect([...(out as Uint8Array)]).toEqual([...bytesOf(20, 2)])
    expect(seen[0]).toEqual([4, 20])
    expect(seen.at(-1)).toEqual([20, 20])
  })

  it('throttles onProgress to one event per 250 ms, keeping the first and the last', async () => {
    const big: ModelFile = { url: `${BASE}/big.bin`, bytes: 100 }
    const f = fakeFetch({ [big.url]: { body: bytesOf(100, 6), chunkSize: 4 } }) // 25 chunks
    let t = 0
    const now = () => (t += 40) // each read of the clock moves it 40 ms
    const seen: { at: number; loaded: number; total: number | null }[] = []
    await fetchModelFileWith(big, { fetch: f, onProgress: (loaded, total) => seen.push({ at: t, loaded, total }) }, now)
    expect(seen[0]).toMatchObject({ loaded: 4, total: 100 })
    expect(seen.at(-1)).toMatchObject({ loaded: 100, total: 100 })
    expect(seen.length).toBeLessThan(25)
    expect(seen.length).toBeGreaterThan(2)
    const middle = seen.slice(0, -1)
    for (let i = 1; i < middle.length; i++) expect(middle[i].at - middle[i - 1].at).toBeGreaterThanOrEqual(250)
  })

  it('a burst of chunks inside 250 ms gives only the first and the final event', async () => {
    const f = fakeFetch(routes())
    const seen: [number, number | null][] = []
    await fetchModelFileWith(c, { fetch: f, onProgress: (l, t) => seen.push([l, t]) }, () => 0)
    expect(seen).toEqual([[4, 30], [30, 30]])
  })

  it('without a store and without a known size, concatenates', async () => {
    const d: ModelFile = { url: `${BASE}/d.bin` }
    const f = fakeFetch({ [d.url]: { body: bytesOf(9, 5), chunkSize: 4, contentLength: null } })
    const seen: [number, number | null][] = []
    const out = await fetchModelFile(d, { fetch: f, onProgress: (l, t) => seen.push([l, t]) })
    expect([...(out as Uint8Array)]).toEqual([...bytesOf(9, 5)])
    // Unknown while it arrives; the final event carries the real size.
    expect(seen.slice(0, -1).every(([, t]) => t === null)).toBe(true)
    expect(seen.at(-1)).toEqual([9, 9])
  })

  it('with cacheStore the second call reads from the store without network', async () => {
    const f = fakeFetch(routes())
    const store = cacheStore('models', { caches: fakeCaches() })
    await fetchModelFile(a, { fetch: f, store })
    const seen: [number, number | null][] = []
    const out = await fetchModelFile(a, { fetch: f, store, onProgress: (l, t) => seen.push([l, t]) })
    expect(f.calls).toHaveLength(1)
    expect([...(out as Uint8Array)]).toEqual([...bytesOf(10, 1)])
    expect(seen).toEqual([[10, 10]])
  })

  it('with opfsStore needs a modelId and throws TypeError before any request', async () => {
    const f = fakeFetch(routes())
    // With the default marker, read() only serves complete models, and a single file never marks one.
    const store = opfsStore('models', { getDirectory: fakeOpfs().getDirectory, marker: false })
    await expect(fetchModelFile(a, { fetch: f, store })).rejects.toBeInstanceOf(TypeError)
    expect(f.calls).toHaveLength(0)

    const out = await fetchModelFile(a, { fetch: f, store, modelId: 'x' })
    expect(out).toBeInstanceOf(Blob)
    const again = await fetchModelFile(a, { fetch: f, store, modelId: 'x' })
    expect(f.calls).toHaveLength(1)
    expect([...(await toBytes(again))!]).toEqual([...bytesOf(10, 1)])
  })

  it('with the default OPFS marker downloads again, since a lone file never completes a model', async () => {
    const f = fakeFetch(routes())
    const store = opfsStore('models', { getDirectory: fakeOpfs().getDirectory })
    await fetchModelFile(a, { fetch: f, store, modelId: 'x' })
    const again = await fetchModelFile(a, { fetch: f, store, modelId: 'x' })
    expect(f.calls).toHaveLength(2)
    expect([...(await toBytes(again))!]).toEqual([...bytesOf(10, 1)])
  })

  it('rethrows download errors', async () => {
    const f = fakeFetch({ [a.url]: { body: bytesOf(10, 1), chunkSize: 4, failAfter: 4 } })
    await expect(fetchModelFile(a, { fetch: f })).rejects.toThrow('Failed to fetch')
  })

  it('releases the response when the store fails before reading the body', async () => {
    const f = fakeFetch(routes())
    const failure = new Error('store refused')
    const store: ModelStore<Uint8Array> = { ...cacheStore('models', { caches: fakeCaches() }), write: async () => { throw failure } }
    await expect(fetchModelFile(a, { fetch: f, store })).rejects.toBe(failure)
    expect(f.calls[0].cancelled || (f.calls[0].init?.signal as AbortSignal).aborted).toBe(true)
  })

  it('with opfsStore, a URL without a file name and no key throws TypeError before any request', async () => {
    const bad: ModelFile = { url: `${BASE}/`, bytes: 3 }
    const f = fakeFetch({ [bad.url]: { body: bytesOf(3, 1) } })
    const store = opfsStore('models', { getDirectory: fakeOpfs().getDirectory })
    await expect(fetchModelFile(bad, { fetch: f, store, modelId: 'x' })).rejects.toBeInstanceOf(TypeError)
    expect(f.calls).toHaveLength(0)
  })
})

describe('public exports', () => {
  it('exposes the manager, fetchModelFile, the stores and the errors, and keeps internals out', () => {
    for (const name of ['createModelManager', 'fetchModelFile', 'cacheStore', 'opfsStore', 'DownloadStalledError',
      'HttpError', 'SizeMismatchError', 'IntegrityError', 'StorageFullError']) {
      expect(typeof (api as Record<string, unknown>)[name]).toBe('function')
    }
    for (const name of ['downloadChunks', 'createSha256', 'createProgressTracker', 'createThrottle', 'collect', 'fetchModelFileWith']) {
      expect((api as Record<string, unknown>)[name]).toBeUndefined()
    }
  })
})

describe('createModelManager with OPFS file names', () => {
  const unet: ModelFile = { url: 'https://hf.invalid/sd/unet/model.onnx', bytes: 4 }
  const vae: ModelFile = { url: 'https://hf.invalid/sd/vae_decoder/model.onnx', bytes: 6 }
  const sd: ModelSpec = { id: 'sd', files: [unet, vae] }
  const sdRoutes = () => ({
    [unet.url]: { body: bytesOf(4, 1) },
    [vae.url]: { body: bytesOf(6, 2) },
  })

  it('rejects two files with the same OPFS name with a TypeError, before any request', async () => {
    const fs = fakeOpfs()
    const f = fakeFetch(sdRoutes())
    const manager = createModelManager({ store: opfsStore('models', { getDirectory: fs.getDirectory }), fetch: f })
    const error = await manager.install(sd).catch((e) => e)
    expect(error).toBeInstanceOf(TypeError)
    expect(String(error.message)).toContain('model.onnx')
    expect(String(error.message)).toContain('key')
    expect(f.calls).toHaveLength(0)
    expect(fs.tree()).toEqual({})
  })

  it('installs them once each file has its own key, and reads each back', async () => {
    const fs = fakeOpfs()
    const keyed: ModelSpec = { id: 'sd', files: [{ ...unet, key: 'unet.onnx' }, { ...vae, key: 'vae.onnx' }] }
    const manager = createModelManager({ store: opfsStore('models', { getDirectory: fs.getDirectory }), fetch: fakeFetch(sdRoutes()) })
    await manager.install(keyed)
    expect([...(await toBytes(await manager.read(keyed, keyed.files[0])))!]).toEqual([...bytesOf(4, 1)])
    expect([...(await toBytes(await manager.read(keyed, keyed.files[1])))!]).toEqual([...bytesOf(6, 2)])
  })

  it('the cache store keys by URL, so the same last segment is fine there', async () => {
    const manager = createModelManager({ store: cacheStore('models', { caches: fakeCaches() }), fetch: fakeFetch(sdRoutes()) })
    await manager.install(sd)
    expect([...(await toBytes(await manager.read(sd, unet)))!]).toEqual([...bytesOf(4, 1)])
  })
})

describe('createModelManager re-installing over a marked OPFS model', () => {
  it('a failed re-download leaves the model not installed and keeps the good files', async () => {
    const fs = fakeOpfs()
    const r = routes()
    const f = fakeFetch(r)
    const manager = createModelManager({ store: opfsStore('models', { getDirectory: fs.getDirectory }), fetch: f })
    await manager.install(model)
    fs.seed('models/tiny/c.bin', bytesOf(5, 9)) // damaged after the install
    r[c.url] = { ...r[c.url], failAfter: 8 }

    await expect(manager.install(model)).rejects.toThrow()

    expect(await manager.isInstalled(model)).toBe(false)
    expect(fs.tree()['models/tiny/b.bin']).toBe(20)
    expect(fs.tree()['models/tiny/c.bin']).toBe(5) // the old copy stays: an aborted writable commits nothing
    expect(await manager.read(model, b)).toBeNull()
    r[c.url] = routes()[c.url]
    await manager.install(model)
    expect(await manager.isInstalled(model)).toBe(true)
    expect([...(await toBytes(await manager.read(model, c)))!]).toEqual([...bytesOf(30, 3)])
  })
})

describe('createModelManager remove and clear during an install', () => {
  it('remove cancels the running install, waits for it, and nothing comes back', async () => {
    const { f, manager, release, waiting } = gatedSetup()
    const p = manager.install(model)
    const signal = await waiting()
    const removed = manager.remove(model)
    expect(signal.aborted).toBe(true)
    release()
    await expect(p).rejects.toMatchObject({ name: 'AbortError' })
    await removed
    expect(await manager.isInstalled(model)).toBe(false)
    expect(await manager.read(model, a)).toBeNull()
    expect(callsTo(f, c)).toBe(0)
  })

  it('remove also waits for an install that is still winding down after its callers left', async () => {
    const inner = cacheStore('models', { caches: fakeCaches() })
    let open!: () => void
    const gate = new Promise<void>((resolve) => { open = resolve })
    const hasCalled = vi.fn()
    // A store whose lookups ignore cancellation, so the run keeps going for a while after abort.
    const store: ModelStore<Uint8Array> = {
      ...inner,
      has: async (id, file) => { hasCalled(); await gate; return inner.has(id, file) },
    }
    const storeRemove = vi.spyOn(store, 'remove')
    const f = fakeFetch(routes())
    const manager = createModelManager({ store, fetch: f })
    const ctrl = new AbortController()
    const p = manager.install(model, { signal: ctrl.signal })
    await vi.waitFor(() => expect(hasCalled).toHaveBeenCalled())
    ctrl.abort()
    await expect(p).rejects.toMatchObject({ name: 'AbortError' })

    const removed = manager.remove(model)
    await new Promise((r) => setTimeout(r, 10))
    expect(storeRemove).not.toHaveBeenCalled()
    open()
    await removed
    expect(storeRemove).toHaveBeenCalledTimes(1)
    expect(f.calls).toHaveLength(0)
    expect(await manager.isInstalled(model)).toBe(false)
  })

  it('clear cancels every running install before clearing the store', async () => {
    const { manager, release, waiting } = gatedSetup()
    const p1 = manager.install(model)
    const p2 = manager.install(model)
    const signal = await waiting()
    const cleared = manager.clear()
    expect(signal.aborted).toBe(true)
    release()
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' })
    await expect(p2).rejects.toMatchObject({ name: 'AbortError' })
    await cleared
    expect(await manager.isInstalled(model)).toBe(false)
  })

  it('with OPFS, remove during an install leaves no folder behind', async () => {
    const fs = fakeOpfs()
    const r = routes()
    r[b.url] = { ...r[b.url], hangAfter: 4 }
    const f = fakeFetch(r)
    const manager = createModelManager({ store: opfsStore('models', { getDirectory: fs.getDirectory }), fetch: f })
    const p = manager.install(model)
    await vi.waitFor(() => expect(f.calls.find((x) => x.url === b.url)?.bytesSent).toBeGreaterThan(0))
    await manager.remove(model)
    await expect(p).rejects.toMatchObject({ name: 'AbortError' })
    expect(fs.tree()).toEqual({})
    expect(fs.dirs()).toEqual(['models'])
  })
})

describe('fetchModelFile with a custom store', () => {
  it('passes modelId through to stores that are not OPFS', async () => {
    const inner = cacheStore('models', { caches: fakeCaches() })
    const store: ModelStore<Uint8Array> = { ...inner }
    const has = vi.spyOn(store, 'has')
    const write = vi.spyOn(store, 'write')
    await fetchModelFile(a, { fetch: fakeFetch(routes()), store, modelId: 'tiny' })
    expect(has.mock.calls[0][0]).toBe('tiny')
    expect(write.mock.calls[0][0]).toBe('tiny')
  })
})

describe('createModelManager with OPFS model ids', () => {
  it('rejects an id with a ".." segment before any request', async () => {
    const f = fakeFetch(routes())
    const manager = createModelManager({ store: opfsStore('models', { getDirectory: fakeOpfs().getDirectory }), fetch: f })
    await expect(manager.install({ id: 'a/../b', files: [a] })).rejects.toBeInstanceOf(TypeError)
    expect(f.calls).toHaveLength(0)
  })
})

describe('0.1.2 fixes', () => {
  const loose: ModelFile = { url: `${BASE}/loose.bin` }
  const unsized: ModelSpec = { id: 'unsized', files: [a, loose] }
  const unsizedRoutes = (): Record<string, FakeRoute> => ({ ...routes(), [loose.url]: { body: bytesOf(7, 4) } })

  it('reinstalling an installed model offline keeps it installed when a file has no bytes', async () => {
    const fs = fakeOpfs()
    const f = fakeFetch(unsizedRoutes())
    const store = opfsStore('models', { getDirectory: fs.getDirectory })
    await createModelManager({ store, fetch: f }).install(unsized)

    const offline = (() => Promise.reject(new TypeError('Failed to fetch'))) as unknown as typeof fetch
    const manager = createModelManager({ store, fetch: offline })
    await manager.install(unsized)

    expect(await manager.isInstalled(unsized)).toBe(true)
    expect([...(await toBytes(await manager.read(unsized, loose)))!]).toEqual([...bytesOf(7, 4)])
  })

  it('reinstalling an installed model still repairs a damaged file that declares bytes', async () => {
    const fs = fakeOpfs()
    const f = fakeFetch(unsizedRoutes())
    const manager = createModelManager({ store: opfsStore('models', { getDirectory: fs.getDirectory }), fetch: f })
    await manager.install(unsized)
    fs.seed('models/unsized/a.bin', bytesOf(3, 9))
    const before = f.calls.length

    await manager.install(unsized)

    expect(f.calls.slice(before).map((c) => c.url)).toEqual([a.url])
    expect([...(await toBytes(await manager.read(unsized, a)))!]).toEqual([...bytesOf(10, 1)])
  })

  it('an OPFS file named like the completion marker is refused before any request', async () => {
    const f = fakeFetch(routes())
    const manager = createModelManager({ store: opfsStore('models', { getDirectory: fakeOpfs().getDirectory }), fetch: f })
    const clash: ModelSpec = { id: 'clash', files: [a, { ...b, key: 'download-complete' }] }
    await expect(manager.install(clash)).rejects.toThrow(/completion marker/)
    expect(f.calls).toHaveLength(0)
  })

  it('the marker name is free when the marker is disabled', async () => {
    const f = fakeFetch(routes())
    const store = opfsStore('models', { getDirectory: fakeOpfs().getDirectory, marker: false })
    const named: ModelSpec = { id: 'named', files: [{ ...a, key: 'download-complete' }] }
    await createModelManager({ store, fetch: f }).install(named)
    expect(f.calls).toHaveLength(1)
  })

  it('an OPFS key with "/" is refused before any request', async () => {
    const f = fakeFetch(routes())
    const manager = createModelManager({ store: opfsStore('models', { getDirectory: fakeOpfs().getDirectory }), fetch: f })
    const nested: ModelSpec = { id: 'nested', files: [{ ...a, key: 'onnx/a.bin' }] }
    await expect(manager.install(nested)).rejects.toThrow(/contains "\/"/)
    await expect(fetchModelFile({ ...a, key: 'onnx/a.bin' }, {
      store: opfsStore('models', { getDirectory: fakeOpfs().getDirectory }), modelId: 'nested', fetch: f,
    })).rejects.toThrow(TypeError)
    expect(f.calls).toHaveLength(0)
  })

  it('fetchModelFile is typed by its store', async () => {
    const f = fakeFetch(routes())
    const bytes: Uint8Array = await fetchModelFile(a, { fetch: f })
    const cached: Uint8Array = await fetchModelFile(b, { store: cacheStore('t', { caches: fakeCaches() }), fetch: f })
    const blob: Blob = await fetchModelFile(c, { store: opfsStore('t', { getDirectory: fakeOpfs().getDirectory }), modelId: 'm', fetch: f })
    expect(bytes.byteLength + cached.byteLength + blob.size).toBe(60)
  })
})
