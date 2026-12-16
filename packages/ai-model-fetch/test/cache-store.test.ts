import { afterEach, describe, expect, it, vi } from 'vitest'
import { cacheStore } from '../src/stores/cache'
import { IntegrityError } from '../src/errors'
import type { DownloadBody, ModelFile, ModelSpec } from '../src/types'
import { fakeCaches } from './fakes/caches'

const NAME = 'models-test'
const bytesOf = (n: number, fill = 7) => new Uint8Array(n).fill(fill)

function body(parts: Uint8Array[], total: number | null): DownloadBody {
  return { total, chunks: (async function* () { for (const p of parts) yield p })() }
}

function failingBody(error: Error): DownloadBody {
  return { total: 4, chunks: (async function* () { yield bytesOf(2); throw error })() }
}

const file: ModelFile = { url: 'https://example.invalid/a.bin', bytes: 6 }
const model: ModelSpec = { id: 'm', files: [file, { url: 'https://example.invalid/b.bin', bytes: 3 }] }

afterEach(() => vi.restoreAllMocks())

describe('cacheStore write/read', () => {
  it('preallocates with total and returns exact bytes', async () => {
    const store = cacheStore(NAME, { caches: fakeCaches() })
    const out = await store.write('m', file, body([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])], 6))
    expect([...out]).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('grows when total is smaller than the real size', async () => {
    const store = cacheStore(NAME, { caches: fakeCaches() })
    const out = await store.write('m', { url: file.url }, body([bytesOf(5, 1), bytesOf(5, 2)], 3))
    expect(out.byteLength).toBe(10)
    expect([...out.subarray(4, 6)]).toEqual([1, 2])
  })

  it('returns a right-sized buffer when total was larger than the real size', async () => {
    const store = cacheStore(NAME, { caches: fakeCaches() })
    const out = await store.write('m', { url: file.url }, body([bytesOf(4)], 100))
    expect(out.byteLength).toBe(4)
  })

  it('concatenates when total is null', async () => {
    const store = cacheStore(NAME, { caches: fakeCaches() })
    const out = await store.write('m', { url: file.url }, body([bytesOf(2, 1), bytesOf(3, 2)], null))
    expect([...out]).toEqual([1, 1, 2, 2, 2])
  })

  it('has is true and read returns the same bytes after write', async () => {
    const store = cacheStore(NAME, { caches: fakeCaches() })
    const written = await store.write('m', file, body([bytesOf(6, 9)], 6))
    expect(await store.has('m', file)).toBe(true)
    expect([...(await store.read('m', file))!]).toEqual([...written])
  })

  it('stores Content-Type and Content-Length headers', async () => {
    const caches = fakeCaches()
    const store = cacheStore(NAME, { caches })
    await store.write('m', file, body([bytesOf(6)], 6))
    const res = await (await caches.open(NAME)).match(file.url)
    expect(res!.headers.get('content-type')).toBe('application/octet-stream')
    expect(res!.headers.get('content-length')).toBe('6')
  })

  it('uses a custom key', async () => {
    const caches = fakeCaches()
    const key = 'https://simpletts.invalid/piper/models/x/model.onnx'
    const f: ModelFile = { url: 'https://cdn.invalid/model.onnx', bytes: 6, key }
    const store = cacheStore(NAME, { caches })
    await store.write('m', f, body([bytesOf(6)], 6))
    expect(caches.urls(NAME)).toEqual([key])
    expect(await store.has('m', f)).toBe(true)
    expect((await store.read('m', f))!.byteLength).toBe(6)
  })

  it('on a full quota returns the bytes, warns once and has is false', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const store = cacheStore(NAME, { caches: fakeCaches({ quotaBytes: 2 }) })
    const out = await store.write('m', file, body([bytesOf(6)], 6))
    expect(out.byteLength).toBe(6)
    await store.write('m', { url: 'https://example.invalid/c.bin', bytes: 6 }, body([bytesOf(6)], 6))
    expect(warn).toHaveBeenCalledTimes(1)
    expect(await store.has('m', file)).toBe(false)
  })

  it('rethrows when body.chunks throws and stores nothing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const caches = fakeCaches()
    const store = cacheStore(NAME, { caches })
    const error = new IntegrityError(file.url)
    await expect(store.write('m', file, failingBody(error))).rejects.toBe(error)
    expect(caches.urls(NAME)).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('cacheStore without storage', () => {
  it('works with caches: null and nothing throws', async () => {
    const store = cacheStore(NAME, { caches: null })
    const out = await store.write('m', file, body([bytesOf(6)], 6))
    expect(out.byteLength).toBe(6)
    expect(await store.has('m', file)).toBe(false)
    expect(await store.isComplete(model)).toBe(false)
    expect(await store.read('m', file)).toBeNull()
    await store.markComplete(model)
    await store.remove(model)
    await store.clear()
  })

  it('treats a throwing open() like no storage', async () => {
    const caches = { open: async () => { throw new DOMException('insecure', 'SecurityError') }, delete: async () => false } as unknown as CacheStorage
    const store = cacheStore(NAME, { caches })
    const out = await store.write('m', file, body([bytesOf(6)], 6))
    expect(out.byteLength).toBe(6)
    expect(await store.has('m', file)).toBe(false)
    expect(await store.read('m', file)).toBeNull()
    await store.clear()
  })
})

describe('cacheStore with an inaccessible globalThis.caches', () => {
  it('degrades to no storage when the getter throws', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'caches')
    Object.defineProperty(globalThis, 'caches', {
      configurable: true,
      get() { throw new DOMException('denied', 'SecurityError') },
    })
    try {
      const store = cacheStore('x')
      expect(await store.has('m', file)).toBe(false)
      const out = await store.write('m', file, body([bytesOf(6)], 6))
      expect(out.byteLength).toBe(6)
    } finally {
      if (original) Object.defineProperty(globalThis, 'caches', original)
      else delete (globalThis as { caches?: unknown }).caches
    }
  })
})

describe('cacheStore has/read validation', () => {
  it('has: wrong Content-Length gives false and deletes the entry', async () => {
    const caches = fakeCaches()
    caches.seed(NAME, file.url, bytesOf(4), { 'content-length': '4' })
    const store = cacheStore(NAME, { caches })
    expect(await store.has('m', file)).toBe(false)
    expect(caches.urls(NAME)).toEqual([])
  })

  it('has: legacy entry without Content-Length gives true', async () => {
    const caches = fakeCaches()
    caches.seed(NAME, file.url, bytesOf(6), {})
    expect(await cacheStore(NAME, { caches }).has('m', file)).toBe(true)
  })

  it('has: false when missing', async () => {
    expect(await cacheStore(NAME, { caches: fakeCaches() }).has('m', file)).toBe(false)
  })

  it('read: legacy body of the wrong size gives null and deletes the entry', async () => {
    const caches = fakeCaches()
    caches.seed(NAME, file.url, bytesOf(4), {})
    const store = cacheStore(NAME, { caches })
    expect(await store.read('m', file)).toBeNull()
    expect(caches.urls(NAME)).toEqual([])
  })

  it('read: without file.bytes returns whatever is stored', async () => {
    const caches = fakeCaches()
    caches.seed(NAME, file.url, bytesOf(4), {})
    const out = await cacheStore(NAME, { caches }).read('m', { url: file.url })
    expect(out!.byteLength).toBe(4)
  })

  it('read: missing gives null', async () => {
    expect(await cacheStore(NAME, { caches: fakeCaches() }).read('m', file)).toBeNull()
  })
})

describe('cacheStore model-level operations', () => {
  it('isComplete is true only when every file is stored; markComplete does nothing', async () => {
    const caches = fakeCaches()
    const store = cacheStore(NAME, { caches })
    await store.write('m', model.files[0], body([bytesOf(6)], 6))
    expect(await store.isComplete(model)).toBe(false)
    await store.markComplete(model)
    expect(await store.isComplete(model)).toBe(false)
    await store.write('m', model.files[1], body([bytesOf(3)], 3))
    expect(await store.isComplete(model)).toBe(true)
  })

  it('remove deletes only that model keys; clear deletes the cache', async () => {
    const caches = fakeCaches()
    const store = cacheStore(NAME, { caches })
    const other = 'https://example.invalid/other.bin'
    caches.seed(NAME, other, bytesOf(2))
    await store.write('m', model.files[0], body([bytesOf(6)], 6))
    await store.write('m', model.files[1], body([bytesOf(3)], 3))
    await store.remove(model)
    expect(caches.urls(NAME)).toEqual([other])
    await store.clear()
    expect(caches.names()).not.toContain(NAME)
  })
})

describe('collect preallocation', () => {
  it('a huge or bogus total does not throw and the result is exact', async () => {
    const store = cacheStore(NAME, { caches: fakeCaches() })
    const out = await store.write('m', file, body([new Uint8Array([1, 2]), new Uint8Array([3])], Number.MAX_SAFE_INTEGER))
    expect([...out]).toEqual([1, 2, 3])
  })

  it('a total the allocator rejects falls back to growing', async () => {
    const { collect } = await import('../src/stores/cache')
    const Real = globalThis.Uint8Array
    let refused = 0
    const spy = vi.spyOn(globalThis, 'Uint8Array').mockImplementation(function (this: unknown, ...args: unknown[]) {
      if (args[0] === 100) { refused++; throw new RangeError('Array buffer allocation failed') }
      return Reflect.construct(Real, args)
    } as never)
    try {
      const out = await collect(body([new Real([1, 2]), new Real([3])], 100))
      expect(refused).toBe(1)
      expect([...out]).toEqual([1, 2, 3])
    } finally {
      spy.mockRestore()
    }
  })

  it('collect preallocates the exact total when the allocator allows it', async () => {
    const { collect } = await import('../src/stores/cache')
    const MiB = 1024 * 1024
    const asked: number[] = []
    // The first fake buffer is empty, so it grows to fit; only the first request matters here.
    const alloc = (size: number) => { asked.push(size); return new Uint8Array(asked.length === 1 ? 0 : size) }
    await collect(body([new Uint8Array([1])], 300 * MiB), alloc)
    expect(asked[0]).toBe(300 * MiB)
  })

  it('collect returns the very buffer it allocated when the size was right', async () => {
    const { collect } = await import('../src/stores/cache')
    const allocated = new Uint8Array(3)
    const out = await collect(body([new Uint8Array([1, 2]), new Uint8Array([3])], 3), () => allocated)
    expect(out).toBe(allocated)
    expect([...out]).toEqual([1, 2, 3])
  })

  it('collect falls back to the cap when the exact total is refused', async () => {
    const { collect } = await import('../src/stores/cache')
    const MiB = 1024 * 1024
    const asked: number[] = []
    const alloc = (size: number) => {
      asked.push(size)
      return size === 300 * MiB ? null : new Uint8Array(4)
    }
    const out = await collect(body([new Uint8Array([1, 2]), new Uint8Array([3])], 300 * MiB), alloc)
    expect(asked).toEqual([300 * MiB, 256 * MiB])
    expect([...out]).toEqual([1, 2, 3])
  })

  it('collect joins chunks when neither the exact total nor the cap can be reserved', async () => {
    const { collect } = await import('../src/stores/cache')
    const asked: number[] = []
    const alloc = (size: number) => { asked.push(size); return null }
    const out = await collect(body([new Uint8Array([1, 2]), new Uint8Array([3])], 1000), alloc)
    expect(asked).toEqual([1000])
    expect([...out]).toEqual([1, 2, 3])
  })

  it('growing stops at the known total while the data still fits in it', async () => {
    const { collect } = await import('../src/stores/cache')
    const asked: number[] = []
    // The first buffer is short on purpose; doubling it would ask for 12 bytes of a 10-byte file.
    const alloc = (size: number) => { asked.push(size); return new Uint8Array(asked.length === 1 ? 6 : size) }
    const out = await collect(body([new Uint8Array(4).fill(1), new Uint8Array(4).fill(2), new Uint8Array(2).fill(3)], 10), alloc)
    expect(asked).toEqual([10, 10])
    expect([...out]).toEqual([1, 1, 1, 1, 2, 2, 2, 2, 3, 3])
  })

  it('a refused growth joins the chunks instead of throwing', async () => {
    const { collect } = await import('../src/stores/cache')
    const asked: number[] = []
    const alloc = (size: number) => { asked.push(size); return asked.length === 1 ? new Uint8Array(size) : null }
    const out = await collect(body([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5]), new Uint8Array([6])], 4), alloc)
    expect(asked).toEqual([4, 8])
    expect([...out]).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('a first buffer smaller than the data grows by doubling', async () => {
    const { collect } = await import('../src/stores/cache')
    const sizes: number[] = []
    const Real = globalThis.Uint8Array
    const spy = vi.spyOn(globalThis, 'Uint8Array').mockImplementation(function (this: unknown, ...args: unknown[]) {
      if (typeof args[0] === 'number') sizes.push(args[0])
      return Reflect.construct(Real, args)
    } as never)
    try {
      const out = await collect(body([new Real(4), new Real(4), new Real(4)], 4))
      expect(out.byteLength).toBe(12)
      expect(sizes.slice(0, 3)).toEqual([4, 8, 16])
    } finally {
      spy.mockRestore()
    }
  })
})

describe('cacheStore default storage', () => {
  it('is looked up on each call, so a store created before caches exists still works', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'caches')
    try {
      Reflect.deleteProperty(globalThis, 'caches')
      const store = cacheStore(NAME)
      expect(await store.has('m', file)).toBe(false)
      Object.defineProperty(globalThis, 'caches', { value: fakeCaches(), configurable: true, writable: true })
      await store.write('m', file, body([bytesOf(6, 9)], 6))
      expect(await store.has('m', file)).toBe(true)
      expect([...(await store.read('m', file))!]).toEqual([...bytesOf(6, 9)])
    } finally {
      Reflect.deleteProperty(globalThis, 'caches')
      if (original) Object.defineProperty(globalThis, 'caches', original)
    }
  })

  it('treats a throwing caches getter as no storage', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'caches')
    try {
      Reflect.deleteProperty(globalThis, 'caches')
      Object.defineProperty(globalThis, 'caches', { get() { throw new Error('denied') }, configurable: true })
      const store = cacheStore(NAME)
      const out = await store.write('m', file, body([bytesOf(6)], 6))
      expect(out.byteLength).toBe(6)
      expect(await store.read('m', file)).toBeNull()
    } finally {
      Reflect.deleteProperty(globalThis, 'caches')
      if (original) Object.defineProperty(globalThis, 'caches', original)
    }
  })
})
