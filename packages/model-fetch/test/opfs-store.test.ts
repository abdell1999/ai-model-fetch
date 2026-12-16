import { afterEach, describe, expect, it, vi } from 'vitest'
import { opfsStore } from '../src/stores/opfs'
import { IntegrityError, StorageFullError } from '../src/errors'
import type { DownloadBody, ModelFile, ModelSpec } from '../src/types'
import { fakeOpfs } from './fakes/opfs'

const bytesOf = (n: number, fill = 7) => new Uint8Array(n).fill(fill)

function body(parts: Uint8Array[], total: number | null = null): DownloadBody {
  return { total, chunks: (async function* () { for (const p of parts) yield p })() }
}

function failingBody(error: Error, before = [bytesOf(2)]): DownloadBody {
  return { total: 4, chunks: (async function* () { for (const p of before) yield p; throw error })() }
}

const bytesFrom = async (blob: Blob) => [...new Uint8Array(await blob.arrayBuffer())]

const a: ModelFile = { url: 'https://example.invalid/models/a.bin', bytes: 6 }
const b: ModelFile = { url: 'https://example.invalid/models/b.bin', bytes: 3 }
const model: ModelSpec = { id: 'm', files: [a, b] }

afterEach(() => vi.restoreAllMocks())

describe('opfsStore write', () => {
  it('streams every chunk to the writable and returns the written file', async () => {
    const fs = fakeOpfs()
    const store = opfsStore('models', { getDirectory: fs.getDirectory })
    const out = await store.write('m', a, body([new Uint8Array([1, 2]), new Uint8Array([3, 4]), new Uint8Array([5, 6])], 6))
    expect(fs.writes).toEqual([
      { path: 'models/m/a.bin', bytes: 2 },
      { path: 'models/m/a.bin', bytes: 2 },
      { path: 'models/m/a.bin', bytes: 2 },
    ])
    expect(out).toBeInstanceOf(Blob)
    expect(out.size).toBe(6)
    expect(await bytesFrom(out)).toEqual([1, 2, 3, 4, 5, 6])
    expect(fs.tree()).toEqual({ 'models/m/a.bin': 6 })
  })

  it('keeps the Supertonic layout: root "" and the key as file name', async () => {
    const fs = fakeOpfs()
    const store = opfsStore('', { getDirectory: fs.getDirectory })
    const f: ModelFile = { url: 'https://cdn.invalid/onnx/tts.json', key: 'onnx__tts.json' }
    await store.write('supertonic-3', f, body([bytesOf(4)]))
    expect(fs.tree()).toEqual({ 'supertonic-3/onnx__tts.json': 4 })
  })

  it('keeps the custom Piper layout: piper-custom/<id>/model.onnx', async () => {
    const fs = fakeOpfs()
    const store = opfsStore('piper-custom', { getDirectory: fs.getDirectory })
    await store.write('es_ES-voz', { url: 'https://hf.invalid/voices/es/model.onnx?download=true' }, body([bytesOf(5)]))
    expect(fs.tree()).toEqual({ 'piper-custom/es_ES-voz/model.onnx': 5 })
  })

  it('decodes the URL file name and accepts a multi-segment root', async () => {
    const fs = fakeOpfs()
    const store = opfsStore('/a//b/', { getDirectory: fs.getDirectory })
    await store.write('m', { url: 'https://x.invalid/dir/my%20model.bin' }, body([bytesOf(1)]))
    expect(fs.tree()).toEqual({ 'a/b/m/my model.bin': 1 })
  })

  it('rejects a URL without a file name and no key, before reading the body', async () => {
    const fs = fakeOpfs()
    const store = opfsStore('models', { getDirectory: fs.getDirectory })
    const next = vi.fn()
    const lazy: DownloadBody = { total: null, chunks: { [Symbol.asyncIterator]: () => ({ next }) } }
    await expect(store.write('m', { url: 'https://x.invalid/' }, lazy)).rejects.toBeInstanceOf(TypeError)
    expect(next).not.toHaveBeenCalled()
    expect(fs.tree()).toEqual({})
  })

  it('overwrites a previous file of the wrong size', async () => {
    const fs = fakeOpfs()
    fs.seed('models/m/a.bin', bytesOf(99))
    const store = opfsStore('models', { getDirectory: fs.getDirectory })
    expect(await store.has('m', a)).toBe(false)
    await store.write('m', a, body([bytesOf(6)], 6))
    expect(fs.tree()).toEqual({ 'models/m/a.bin': 6 })
    expect(await store.has('m', a)).toBe(true)
  })

  it('when the body throws midway: aborts, removes the file, keeps earlier files, rethrows', async () => {
    const fs = fakeOpfs()
    const store = opfsStore('models', { getDirectory: fs.getDirectory })
    await store.write('m', b, body([bytesOf(3)], 3))
    const error = new IntegrityError(a.url)
    await expect(store.write('m', a, failingBody(error))).rejects.toBe(error)
    expect(fs.aborts).toEqual(['models/m/a.bin'])
    expect(fs.tree()).toEqual({ 'models/m/b.bin': 3 })
  })

  it('on a full quota throws StorageFullError with the QuotaExceededError as cause and leaves nothing half-written', async () => {
    const fs = fakeOpfs({ quotaBytes: 5 })
    const store = opfsStore('models', { getDirectory: fs.getDirectory })
    const error = await store.write('m', a, body([bytesOf(3), bytesOf(3)], 6)).catch(e => e)
    expect(error).toBeInstanceOf(StorageFullError)
    expect((error as StorageFullError).cause).toBeInstanceOf(DOMException)
    expect(((error as StorageFullError).cause as DOMException).name).toBe('QuotaExceededError')
    expect(fs.aborts).toEqual(['models/m/a.bin'])
    expect(fs.tree()).toEqual({})
  })
})

describe('opfsStore has', () => {
  it('is true when the file exists with the declared size', async () => {
    const fs = fakeOpfs()
    fs.seed('models/m/a.bin', bytesOf(6))
    expect(await opfsStore('models', { getDirectory: fs.getDirectory }).has('m', a)).toBe(true)
  })

  it('is false and keeps the file when the size differs', async () => {
    const fs = fakeOpfs()
    fs.seed('models/m/a.bin', bytesOf(5))
    expect(await opfsStore('models', { getDirectory: fs.getDirectory }).has('m', a)).toBe(false)
    expect(fs.tree()).toEqual({ 'models/m/a.bin': 5 })
  })

  it('is false when the file exists but declares no bytes', async () => {
    const fs = fakeOpfs()
    fs.seed('models/m/a.bin', bytesOf(6))
    expect(await opfsStore('models', { getDirectory: fs.getDirectory }).has('m', { url: a.url })).toBe(false)
  })

  it('is false when the file or its folders are missing', async () => {
    const fs = fakeOpfs()
    const store = opfsStore('models', { getDirectory: fs.getDirectory })
    expect(await store.has('m', a)).toBe(false)
    fs.seed('models/m/b.bin', bytesOf(3))
    expect(await store.has('m', a)).toBe(false)
    expect(fs.dirs()).toEqual(['models', 'models/m']) // lookups never create folders
  })

  it('is false when a folder in the path is a file', async () => {
    const fs = fakeOpfs()
    fs.seed('models/m', bytesOf(1))
    expect(await opfsStore('models', { getDirectory: fs.getDirectory }).has('m', a)).toBe(false)
  })
})

describe('opfsStore with marker', () => {
  it('isComplete only after markComplete, which writes "ok" in the model folder', async () => {
    const fs = fakeOpfs()
    const store = opfsStore('models', { getDirectory: fs.getDirectory })
    await store.write('m', a, body([bytesOf(6)], 6))
    await store.write('m', b, body([bytesOf(3)], 3))
    expect(await store.isComplete(model)).toBe(false)
    await store.markComplete(model)
    expect(await store.isComplete(model)).toBe(true)
    expect(fs.tree()['models/m/download-complete']).toBe(2)
  })

  it('reads the Supertonic data ebook-reader wrote', async () => {
    const fs = fakeOpfs()
    fs.seed('supertonic-3/onnx__tts.json', bytesOf(4, 1))
    fs.seed('supertonic-3/download-complete', new TextEncoder().encode('ok'))
    const store = opfsStore('', { getDirectory: fs.getDirectory })
    const f: ModelFile = { url: 'https://cdn.invalid/onnx/tts.json', key: 'onnx__tts.json', bytes: 4 }
    expect(await store.isComplete({ id: 'supertonic-3', files: [f] })).toBe(true)
    expect(await bytesFrom((await store.read('supertonic-3', f))!)).toEqual([1, 1, 1, 1])
  })

  it('uses a custom marker name', async () => {
    const fs = fakeOpfs()
    const store = opfsStore('models', { getDirectory: fs.getDirectory, marker: 'done' })
    await store.markComplete(model)
    expect(Object.keys(fs.tree())).toEqual(['models/m/done'])
    expect(await store.isComplete(model)).toBe(true)
  })

  it('read returns null without the marker and the file once marked', async () => {
    const fs = fakeOpfs()
    const store = opfsStore('models', { getDirectory: fs.getDirectory })
    await store.write('m', a, body([bytesOf(6, 3)], 6))
    expect(await store.read('m', a)).toBeNull()
    await store.markComplete(model)
    expect(await bytesFrom((await store.read('m', a))!)).toEqual([3, 3, 3, 3, 3, 3])
    expect(await store.read('m', b)).toBeNull()
  })
})

describe('opfsStore with marker: false', () => {
  it('isComplete when every file exists and matches its declared size', async () => {
    const fs = fakeOpfs()
    const store = opfsStore('piper-custom', { getDirectory: fs.getDirectory, marker: false })
    const free: ModelFile = { url: 'https://x.invalid/model.onnx.json' }
    const voice: ModelSpec = { id: 'v', files: [a, free] }
    expect(await store.isComplete(voice)).toBe(false)
    await store.write('v', a, body([bytesOf(6)], 6))
    expect(await store.isComplete(voice)).toBe(false)
    await store.write('v', free, body([bytesOf(2)]))
    expect(await store.isComplete(voice)).toBe(true)
    fs.seed('piper-custom/v/a.bin', bytesOf(4))
    expect(await store.isComplete(voice)).toBe(false)
  })

  it('an empty file without declared bytes (crash mid-download) is not complete and not readable', async () => {
    const fs = fakeOpfs()
    fs.seed('piper-custom/v/model.onnx', new Uint8Array(0))
    const store = opfsStore('piper-custom', { getDirectory: fs.getDirectory, marker: false })
    const onnx: ModelFile = { url: 'https://x.invalid/voices/model.onnx' }
    expect(await store.isComplete({ id: 'v', files: [onnx] })).toBe(false)
    expect(await store.read('v', onnx)).toBeNull()
  })

  it('markComplete writes nothing and read needs no marker', async () => {
    const fs = fakeOpfs()
    const store = opfsStore('piper-custom', { getDirectory: fs.getDirectory, marker: false })
    await store.write('v', a, body([bytesOf(6, 4)], 6))
    await store.markComplete({ id: 'v', files: [a] })
    expect(fs.tree()).toEqual({ 'piper-custom/v/a.bin': 6 })
    expect(await bytesFrom((await store.read('v', a))!)).toEqual([4, 4, 4, 4, 4, 4])
  })
})

describe('opfsStore remove and clear', () => {
  it('remove deletes <root>/<id>/ and leaves other models', async () => {
    const fs = fakeOpfs()
    fs.seed('models/m/a.bin', bytesOf(6))
    fs.seed('models/m/download-complete', bytesOf(2))
    fs.seed('models/other/x.bin', bytesOf(1))
    const store = opfsStore('models', { getDirectory: fs.getDirectory })
    await store.remove(model)
    expect(fs.tree()).toEqual({ 'models/other/x.bin': 1 })
    expect(fs.dirs()).toEqual(['models', 'models/other'])
  })

  it('remove and clear do nothing when the folders are missing', async () => {
    const fs = fakeOpfs()
    const store = opfsStore('a/b', { getDirectory: fs.getDirectory })
    await expect(store.remove(model)).resolves.toBeUndefined()
    await expect(store.clear()).resolves.toBeUndefined()
    expect(fs.dirs()).toEqual([])
  })

  it('clear deletes the root folder only', async () => {
    const fs = fakeOpfs()
    fs.seed('a/b/m/a.bin', bytesOf(6))
    fs.seed('a/keep.bin', bytesOf(1))
    fs.seed('supertonic-3/x', bytesOf(1))
    await opfsStore('a/b', { getDirectory: fs.getDirectory }).clear()
    expect(fs.tree()).toEqual({ 'a/keep.bin': 1, 'supertonic-3/x': 1 })
    expect(fs.dirs()).toEqual(['a', 'supertonic-3'])
  })

  it('clear with an empty root throws TypeError and deletes nothing', async () => {
    const fs = fakeOpfs()
    fs.seed('supertonic-3/x', bytesOf(1))
    const getDirectory = vi.fn(fs.getDirectory)
    await expect(opfsStore('', { getDirectory }).clear()).rejects.toBeInstanceOf(TypeError)
    expect(getDirectory).not.toHaveBeenCalled()
    expect(fs.tree()).toEqual({ 'supertonic-3/x': 1 })
  })
})

describe('opfsStore without OPFS', () => {
  it('getDirectory: null returns a Blob of the chunks and keeps nothing', async () => {
    const store = opfsStore('models', { getDirectory: null })
    const out = await store.write('m', a, body([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])], 6))
    expect(out).toBeInstanceOf(Blob)
    expect(await bytesFrom(out)).toEqual([1, 2, 3, 4, 5, 6])
    expect(await store.has('m', a)).toBe(false)
    expect(await store.isComplete(model)).toBe(false)
    await store.markComplete(model)
    expect(await store.isComplete(model)).toBe(false)
    expect(await store.read('m', a)).toBeNull()
    await expect(store.remove(model)).resolves.toBeUndefined()
    await expect(store.clear()).resolves.toBeUndefined()
  })

  it('without storage, a body error is still rethrown', async () => {
    const error = new IntegrityError(a.url)
    await expect(opfsStore('models', { getDirectory: null }).write('m', a, failingBody(error))).rejects.toBe(error)
  })

  it('treats a rejecting getDirectory (private mode) as no storage for that call', async () => {
    const getDirectory = vi.fn(() => Promise.reject(new DOMException('denied', 'SecurityError')))
    const store = opfsStore('models', { getDirectory })
    expect(await bytesFrom(await store.write('m', a, body([bytesOf(6, 2)], 6)))).toEqual([2, 2, 2, 2, 2, 2])
    expect(await store.has('m', a)).toBe(false)
    expect(await store.isComplete(model)).toBe(false)
    expect(await store.read('m', a)).toBeNull()
    await expect(store.markComplete(model)).resolves.toBeUndefined()
    await expect(store.remove(model)).resolves.toBeUndefined()
    await expect(store.clear()).resolves.toBeUndefined()
  })

  it('defaults to navigator.storage.getDirectory when present', async () => {
    const fs = fakeOpfs()
    vi.stubGlobal('navigator', { storage: { getDirectory: fs.getDirectory } })
    try {
      await opfsStore('models').write('m', a, body([bytesOf(6)], 6))
      expect(fs.tree()).toEqual({ 'models/m/a.bin': 6 })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('defaults to no storage when navigator.storage is missing or its getter throws', async () => {
    vi.stubGlobal('navigator', {})
    try {
      expect(await opfsStore('models').has('m', a)).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
    vi.stubGlobal('navigator', { get storage(): never { throw new Error('blocked') } })
    try {
      const store = opfsStore('models')
      expect((await store.write('m', a, body([bytesOf(6)], 6))).size).toBe(6)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('opfsStore read checks the size', () => {
  it('returns null when bytes is set and the stored size differs, even with the marker', async () => {
    const fs = fakeOpfs()
    fs.seed('models/m/a.bin', bytesOf(3))
    fs.seed('models/m/download-complete', new TextEncoder().encode('ok'))
    const store = opfsStore('models', { getDirectory: fs.getDirectory })
    expect(await store.read('m', a)).toBeNull()
    expect(await store.read('m', { url: a.url })).not.toBeNull()
  })
})

describe('opfsStore rewriting a file of a marked model', () => {
  it('a failed rewrite keeps the previous file and clears the marker', async () => {
    const fs = fakeOpfs()
    const store = opfsStore('models', { getDirectory: fs.getDirectory })
    await store.write('m', a, body([bytesOf(6, 1)], 6))
    await store.write('m', b, body([bytesOf(3, 2)], 3))
    await store.markComplete(model)
    expect(await store.isComplete(model)).toBe(true)

    const error = new IntegrityError(a.url)
    await expect(store.write('m', a, failingBody(error))).rejects.toBe(error)

    expect(fs.aborts).toEqual(['models/m/a.bin'])
    expect(fs.tree()).toEqual({ 'models/m/a.bin': 6, 'models/m/b.bin': 3 })
    expect(await store.has('m', a)).toBe(true)
    expect(await store.isComplete(model)).toBe(false)
  })

  it('a successful rewrite also clears the marker until markComplete runs again', async () => {
    const fs = fakeOpfs()
    const store = opfsStore('models', { getDirectory: fs.getDirectory })
    await store.markComplete(model)
    await store.write('m', a, body([bytesOf(6)], 6))
    expect(await store.isComplete(model)).toBe(false)
    await store.markComplete(model)
    expect(await store.isComplete(model)).toBe(true)
  })
})

describe('opfsStore file names from relative or broken URLs', () => {
  it('resolves a relative URL against the page', async () => {
    const fs = fakeOpfs()
    const store = opfsStore('models', { getDirectory: fs.getDirectory })
    await store.write('m', { url: '/assets/models/rel.bin' }, body([bytesOf(2)]))
    await store.write('m', { url: 'voices/other.onnx?x=1' }, body([bytesOf(1)]))
    expect(fs.tree()).toEqual({ 'models/m/rel.bin': 2, 'models/m/other.onnx': 1 })
  })

  it('without a page URL, a relative URL throws a TypeError that says to set key', async () => {
    vi.stubGlobal('location', undefined)
    try {
      const store = opfsStore('models', { getDirectory: fakeOpfs().getDirectory })
      const error = await store.write('m', { url: 'models/rel.bin' }, body([bytesOf(2)])).catch((e) => e)
      expect(error).toBeInstanceOf(TypeError)
      expect(String(error.message)).toContain('key')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('a malformed escape in the URL throws a TypeError that says to set key', async () => {
    const store = opfsStore('models', { getDirectory: fakeOpfs().getDirectory })
    const error = await store.write('m', { url: 'https://x.invalid/bad%E0%A4%A.bin' }, body([bytesOf(2)])).catch((e) => e)
    expect(error).toBeInstanceOf(TypeError)
    expect(String(error.message)).toContain('key')
  })
})

describe('opfsStore model ids with slashes', () => {
  const hub = 'onnx-community/whisper-base'
  const spec: ModelSpec = { id: hub, files: [a] }

  it('stores them in nested folders and finds them again', async () => {
    const fs = fakeOpfs()
    const store = opfsStore('models', { getDirectory: fs.getDirectory })
    await store.write(hub, a, body([bytesOf(6, 5)], 6))
    await store.markComplete(spec)
    expect(fs.tree()).toEqual({
      'models/onnx-community/whisper-base/a.bin': 6,
      'models/onnx-community/whisper-base/download-complete': 2,
    })
    expect(await store.has(hub, a)).toBe(true)
    expect(await store.isComplete(spec)).toBe(true)
    expect(await bytesFrom((await store.read(hub, a))!)).toEqual([5, 5, 5, 5, 5, 5])
  })

  it('ignores empty segments, and remove deletes only the leaf folder', async () => {
    const fs = fakeOpfs()
    fs.seed('models/onnx-community/other/x.bin', bytesOf(1))
    const store = opfsStore('models', { getDirectory: fs.getDirectory })
    await store.write('/onnx-community//whisper-base/', a, body([bytesOf(6)], 6))
    expect(Object.keys(fs.tree())).toContain('models/onnx-community/whisper-base/a.bin')
    await store.remove(spec)
    expect(fs.tree()).toEqual({ 'models/onnx-community/other/x.bin': 1 })
    expect(fs.dirs()).toEqual(['models', 'models/onnx-community', 'models/onnx-community/other'])
  })

  it.each(['', '/', 'a/../b', './a', 'a/.'])('rejects the id %j with a TypeError', async (id) => {
    const fs = fakeOpfs()
    const store = opfsStore('models', { getDirectory: fs.getDirectory })
    const error = await store.write(id, a, body([bytesOf(6)], 6)).catch((e) => e)
    expect(error).toBeInstanceOf(TypeError)
    expect(String(error.message)).toContain('model id')
    await expect(store.remove({ id, files: [a] })).rejects.toThrow('model id')
    expect(await store.has(id, a)).toBe(false)
    expect(fs.tree()).toEqual({})
  })
})

describe('opfsStore default storage', () => {
  it('is looked up on each call, so a store created before navigator.storage exists still works', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    try {
      vi.stubGlobal('navigator', {})
      const store = opfsStore('models')
      const fs = fakeOpfs()
      vi.stubGlobal('navigator', { storage: { getDirectory: fs.getDirectory } })
      await store.write('m', a, body([bytesOf(6)], 6))
      await store.markComplete({ id: 'm', files: [a] })
      expect(fs.tree()).toEqual({ 'models/m/a.bin': 6, 'models/m/download-complete': 2 })
      expect(await bytesFrom((await store.read('m', a))!)).toEqual([...bytesOf(6)])
    } finally {
      vi.unstubAllGlobals()
      if (original) Object.defineProperty(globalThis, 'navigator', original)
    }
  })

  it('treats a throwing navigator.storage getter as no storage', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    try {
      vi.stubGlobal('navigator', { get storage(): never { throw new Error('denied') } })
      const store = opfsStore('models')
      const out = await store.write('m', a, body([bytesOf(6)], 6))
      expect(out.size).toBe(6)
      expect(await store.read('m', a)).toBeNull()
    } finally {
      vi.unstubAllGlobals()
      if (original) Object.defineProperty(globalThis, 'navigator', original)
    }
  })
})
