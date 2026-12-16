import { afterEach, describe, expect, it, vi } from 'vitest'
import { downloadChunks } from '../src/core/download'
import { DownloadStalledError, HttpError, IntegrityError, SizeMismatchError } from '../src/errors'
import type { DownloadBody } from '../src/types'
import { fakeFetch } from './fakes/fetch'

const URL_A = 'https://models.test/a.bin'

function bytes(n: number, seed = 7): Uint8Array {
  const out = new Uint8Array(n)
  for (let i = 0; i < n; i++) out[i] = (i * 31 + seed) & 0xff
  return out
}

async function sha256Hex(data: Uint8Array): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', data)
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function collect(body: DownloadBody): Promise<Uint8Array[]> {
  const out: Uint8Array[] = []
  for await (const chunk of body.chunks) out.push(chunk)
  return out
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.length
  }
  return out
}

/** Estado de una promesa sin esperarla. */
function track<T>(p: Promise<T>) {
  const state: { settled: boolean; value?: T; error?: unknown } = { settled: false }
  p.then(
    (value) => Object.assign(state, { settled: true, value }),
    (error) => Object.assign(state, { settled: true, error }),
  )
  return state
}

/** Deja correr las microtareas pendientes sin avanzar el reloj. */
async function ticks(n = 20): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve()
}

afterEach(() => {
  vi.useRealTimers()
})

describe('downloadChunks', () => {
  it('entrega todos los bytes en orden', async () => {
    const data = bytes(1000)
    const fetch = fakeFetch({ [URL_A]: { body: data, chunkSize: 128 } })
    const body = await downloadChunks({ url: URL_A }, { fetch })
    const chunks = await collect(body)
    expect(chunks.length).toBe(8)
    expect(concat(chunks)).toEqual(data)
  })

  it('total: file.bytes, si no Content-Length, si no null', async () => {
    const data = bytes(50)
    const withBytes = await downloadChunks({ url: URL_A, bytes: 50 }, { fetch: fakeFetch({ [URL_A]: { body: data, contentLength: 999 } }) })
    expect(withBytes.total).toBe(50)
    await collect(withBytes)

    const withLength = await downloadChunks({ url: URL_A }, { fetch: fakeFetch({ [URL_A]: { body: data, contentLength: 40 } }) })
    expect(withLength.total).toBe(40)
    await collect(withLength)

    const without = await downloadChunks({ url: URL_A }, { fetch: fakeFetch({ [URL_A]: { body: data, contentLength: null } }) })
    expect(without.total).toBeNull()
    expect(concat(await collect(without))).toEqual(data)
  })

  it('Content-Length no numérico o negativo da total null', async () => {
    for (const bad of [-1, Number.NaN]) {
      const body = await downloadChunks({ url: URL_A }, { fetch: fakeFetch({ [URL_A]: { body: bytes(10), contentLength: bad } }) })
      expect(body.total).toBeNull()
      await collect(body)
    }
  })

  it('init lleva credentials: omit por defecto y se puede sobrescribir', async () => {
    const fetch = fakeFetch({ [URL_A]: { body: bytes(10) } })
    await collect(await downloadChunks({ url: URL_A }, { fetch }))
    expect(fetch.calls[0].init?.credentials).toBe('omit')
    expect(fetch.calls[0].init?.signal).toBeInstanceOf(AbortSignal)

    await collect(await downloadChunks({ url: URL_A }, { fetch, init: { credentials: 'include', cache: 'no-store' } }))
    expect(fetch.calls[1].init?.credentials).toBe('include')
    expect(fetch.calls[1].init?.cache).toBe('no-store')
  })

  it('usa el fetch global si no se pasa ninguno', async () => {
    const fetch = fakeFetch({ [URL_A]: { body: bytes(10) } })
    vi.stubGlobal('fetch', fetch)
    try {
      await collect(await downloadChunks({ url: URL_A }))
      expect(fetch.calls).toHaveLength(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('HTTP 404 rechaza con HttpError y status 404', async () => {
    const fetch = fakeFetch({})
    const err = await downloadChunks({ url: URL_A }, { fetch }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(HttpError)
    expect((err as HttpError).status).toBe(404)
    expect((err as HttpError).url).toBe(URL_A)
  })

  it('un error de red a mitad sale del iterador', async () => {
    const fetch = fakeFetch({ [URL_A]: { body: bytes(100), chunkSize: 10, failAfter: 30 } })
    const body = await downloadChunks({ url: URL_A }, { fetch })
    await expect(collect(body)).rejects.toBeInstanceOf(TypeError)
  })

  describe('parada', () => {
    it('sin datos durante stallMs rechaza con DownloadStalledError', async () => {
      vi.useFakeTimers()
      const fetch = fakeFetch({ [URL_A]: { body: bytes(100), chunkSize: 10, hangAfter: 20 } })
      const body = await downloadChunks({ url: URL_A }, { fetch, stallMs: 30_000 })
      const state = track(collect(body))
      await vi.advanceTimersByTimeAsync(29_999)
      expect(state.settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(state.error).toBeInstanceOf(DownloadStalledError)
      expect((state.error as DownloadStalledError).ms).toBe(30_000)
      expect(fetch.calls[0].init?.signal?.aborted).toBe(true)
      expect(fetch.calls[0].cancelled).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('por defecto la parada es de 30 s', async () => {
      vi.useFakeTimers()
      const fetch = fakeFetch({ [URL_A]: { body: bytes(100), hangAfter: 0 } })
      const body = await downloadChunks({ url: URL_A }, { fetch })
      const state = track(collect(body))
      await vi.advanceTimersByTimeAsync(29_999)
      expect(state.settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(state.error).toBeInstanceOf(DownloadStalledError)
    })

    it('cubre la espera de cabeceras', async () => {
      vi.useFakeTimers()
      const fetch = fakeFetch({ [URL_A]: { body: bytes(10), hangHeaders: true } })
      const state = track(downloadChunks({ url: URL_A }, { fetch, stallMs: 5_000 }))
      await vi.advanceTimersByTimeAsync(4_999)
      expect(state.settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(state.error).toBeInstanceOf(DownloadStalledError)
      expect(fetch.calls[0].init?.signal?.aborted).toBe(true)
    })

    it('se rearma en cada trozo', async () => {
      vi.useFakeTimers()
      const data = bytes(30)
      const fetch = fakeFetch({ [URL_A]: { body: data, chunkSize: 10 } })
      const body = await downloadChunks({ url: URL_A }, { fetch, stallMs: 1_000 })
      const it = body.chunks[Symbol.asyncIterator]()
      const got: Uint8Array[] = []
      for (;;) {
        const r = await it.next()
        if (r.done) break
        got.push(r.value)
        // Consumidor lento: no es una parada, nadie está esperando datos.
        await vi.advanceTimersByTimeAsync(5_000)
      }
      expect(concat(got)).toEqual(data)
    })

    it('con stallMs: 0 no rechaza nunca', async () => {
      vi.useFakeTimers()
      const fetch = fakeFetch({ [URL_A]: { body: bytes(100), chunkSize: 10, hangAfter: 20 } })
      const ac = new AbortController()
      const body = await downloadChunks({ url: URL_A }, { fetch, stallMs: 0, signal: ac.signal })
      const state = track(collect(body))
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(state.settled).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
      ac.abort()
      await ticks()
      expect((state.error as DOMException).name).toBe('AbortError')
    })
  })

  describe('cancelación', () => {
    it('señal ya cancelada: AbortError sin llamar a fetch', async () => {
      const fetch = fakeFetch({ [URL_A]: { body: bytes(10) } })
      const ac = new AbortController()
      ac.abort()
      const err = await downloadChunks({ url: URL_A }, { fetch, signal: ac.signal }).catch((e: unknown) => e)
      expect((err as DOMException).name).toBe('AbortError')
      expect(fetch.calls).toHaveLength(0)
    })

    it('cancelar con una lectura pendiente rechaza al momento', async () => {
      vi.useFakeTimers()
      const fetch = fakeFetch({ [URL_A]: { body: bytes(100), chunkSize: 10, hangAfter: 10 } })
      const ac = new AbortController()
      const body = await downloadChunks({ url: URL_A }, { fetch, signal: ac.signal })
      const it = body.chunks[Symbol.asyncIterator]()
      expect((await it.next()).done).toBe(false)
      const state = track(it.next())
      await vi.advanceTimersByTimeAsync(0)
      expect(state.settled).toBe(false)
      ac.abort()
      await ticks()
      expect(state.settled).toBe(true)
      expect((state.error as DOMException).name).toBe('AbortError')
      expect(fetch.calls[0].init?.signal?.aborted).toBe(true)
      expect(fetch.calls[0].cancelled).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('cancelar esperando cabeceras rechaza con AbortError', async () => {
      const fetch = fakeFetch({ [URL_A]: { body: bytes(10), hangHeaders: true } })
      const ac = new AbortController()
      const p = downloadChunks({ url: URL_A }, { fetch, signal: ac.signal })
      ac.abort()
      const err = await p.catch((e: unknown) => e)
      expect((err as DOMException).name).toBe('AbortError')
      expect(fetch.calls[0].init?.signal?.aborted).toBe(true)
    })

    it('cancelar entre trozos hace fallar la siguiente lectura', async () => {
      const fetch = fakeFetch({ [URL_A]: { body: bytes(100), chunkSize: 10 } })
      const ac = new AbortController()
      const body = await downloadChunks({ url: URL_A }, { fetch, signal: ac.signal })
      const it = body.chunks[Symbol.asyncIterator]()
      await it.next()
      ac.abort()
      const err = await it.next().catch((e: unknown) => e)
      expect((err as DOMException).name).toBe('AbortError')
    })

    it('quita el listener de la señal externa al terminar', async () => {
      const ac = new AbortController()
      const remove = vi.spyOn(ac.signal, 'removeEventListener')
      const fetch = fakeFetch({ [URL_A]: { body: bytes(10) } })
      await collect(await downloadChunks({ url: URL_A }, { fetch, signal: ac.signal }))
      expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    })

    it('salir del bucle antes de tiempo cancela el lector, aborta el fetch y limpia', async () => {
      vi.useFakeTimers()
      const ac = new AbortController()
      const remove = vi.spyOn(ac.signal, 'removeEventListener')
      const fetch = fakeFetch({ [URL_A]: { body: bytes(100), chunkSize: 10 } })
      const body = await downloadChunks({ url: URL_A }, { fetch, signal: ac.signal })
      for await (const _ of body.chunks) break
      expect(fetch.calls[0].cancelled).toBe(true)
      expect(fetch.calls[0].init?.signal?.aborted).toBe(true)
      expect(fetch.calls[0].bytesSent).toBe(10)
      expect(remove).toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    })

    it('return() antes de leer nada también limpia', async () => {
      const fetch = fakeFetch({ [URL_A]: { body: bytes(100), chunkSize: 10 } })
      const body = await downloadChunks({ url: URL_A }, { fetch })
      const it = body.chunks[Symbol.asyncIterator]()
      await it.return?.()
      expect(fetch.calls[0].cancelled).toBe(true)
      expect(fetch.calls[0].init?.signal?.aborted).toBe(true)
    })

    it('chunks solo se puede recorrer una vez', async () => {
      const fetch = fakeFetch({ [URL_A]: { body: bytes(10) } })
      const body = await downloadChunks({ url: URL_A }, { fetch })
      await collect(body)
      expect(() => body.chunks[Symbol.asyncIterator]()).toThrow()
    })
  })

  describe('validación', () => {
    it('más bytes que file.bytes: SizeMismatchError sin leer el resto', async () => {
      const fetch = fakeFetch({ [URL_A]: { body: bytes(1000), chunkSize: 10 } })
      const body = await downloadChunks({ url: URL_A, bytes: 25 }, { fetch })
      const got: Uint8Array[] = []
      const err = await (async () => {
        for await (const c of body.chunks) got.push(c)
      })().catch((e: unknown) => e)
      expect(err).toBeInstanceOf(SizeMismatchError)
      expect((err as SizeMismatchError).expected).toBe(25)
      expect((err as SizeMismatchError).actual).toBe(30)
      expect(concat(got).length).toBe(20)
      expect(fetch.calls[0].bytesSent).toBe(30)
      expect(fetch.calls[0].cancelled).toBe(true)
    })

    it('menos bytes que file.bytes: SizeMismatchError al final, antes de done', async () => {
      const data = bytes(20)
      const fetch = fakeFetch({ [URL_A]: { body: data, chunkSize: 10 } })
      const body = await downloadChunks({ url: URL_A, bytes: 30 }, { fetch })
      const it = body.chunks[Symbol.asyncIterator]()
      expect((await it.next()).done).toBe(false)
      expect((await it.next()).done).toBe(false)
      const err = await it.next().catch((e: unknown) => e)
      expect(err).toBeInstanceOf(SizeMismatchError)
      expect((err as SizeMismatchError).actual).toBe(20)
    })

    it('sha256 distinto: IntegrityError antes de done', async () => {
      const data = bytes(100)
      const fetch = fakeFetch({ [URL_A]: { body: data, chunkSize: 40 } })
      const body = await downloadChunks({ url: URL_A, sha256: await sha256Hex(bytes(100, 8)) }, { fetch })
      const it = body.chunks[Symbol.asyncIterator]()
      for (let i = 0; i < 3; i++) expect((await it.next()).done).toBe(false)
      const err = await it.next().catch((e: unknown) => e)
      expect(err).toBeInstanceOf(IntegrityError)
    })

    it('sha256 correcto, en mayúsculas, pasa', async () => {
      const data = bytes(5000)
      const fetch = fakeFetch({ [URL_A]: { body: data, chunkSize: 777 } })
      const sha256 = (await sha256Hex(data)).toUpperCase()
      const body = await downloadChunks({ url: URL_A, bytes: 5000, sha256 }, { fetch })
      expect(concat(await collect(body))).toEqual(data)
    })

    it('proxy que responde 200 con HTML: falla por tamaño o por integridad', async () => {
      const html = new TextEncoder().encode('<!doctype html><title>Login</title>')
      const model = bytes(4096)
      const routes = { [URL_A]: { body: html } }

      const bySize = await downloadChunks({ url: URL_A, bytes: model.length }, { fetch: fakeFetch(routes) })
      await expect(collect(bySize)).rejects.toBeInstanceOf(SizeMismatchError)

      const byHash = await downloadChunks({ url: URL_A, sha256: await sha256Hex(model) }, { fetch: fakeFetch(routes) })
      await expect(collect(byHash)).rejects.toBeInstanceOf(IntegrityError)
    })

    it('respuesta sin body: un solo trozo con todo', async () => {
      const data = bytes(300)
      const fetch = fakeFetch({ [URL_A]: { body: data, noBody: true } })
      const body = await downloadChunks({ url: URL_A, bytes: 300, sha256: await sha256Hex(data) }, { fetch })
      const chunks = await collect(body)
      expect(chunks).toHaveLength(1)
      expect(chunks[0]).toEqual(data)
    })

    it('respuesta sin body más grande que file.bytes: SizeMismatchError', async () => {
      const fetch = fakeFetch({ [URL_A]: { body: bytes(300), noBody: true } })
      const body = await downloadChunks({ url: URL_A, bytes: 100 }, { fetch })
      await expect(collect(body)).rejects.toBeInstanceOf(SizeMismatchError)
    })
  })
})
