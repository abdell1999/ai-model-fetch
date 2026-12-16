interface Entry { bytes: Uint8Array; headers: Record<string, string> }

export interface FakeCaches extends CacheStorage {
  /** Plants an entry; pass `headers: {}` for a legacy one without Content-Length. */
  seed(cacheName: string, url: string, bytes: Uint8Array, headers?: Record<string, string>): void
  /** Keys currently stored in a cache. */
  urls(cacheName: string): string[]
  /** Names of the caches that exist. */
  names(): string[]
}

/** In-memory subset of CacheStorage/Cache, keyed by URL string. */
export function fakeCaches(opts: { quotaBytes?: number } = {}): FakeCaches {
  const stores = new Map<string, Map<string, Entry>>()
  const used = () => {
    let n = 0
    for (const s of stores.values()) for (const e of s.values()) n += e.bytes.byteLength
    return n
  }
  const keyOf = (r: RequestInfo | URL) => (typeof r === 'string' ? r : r instanceof URL ? r.href : r.url)

  function cacheFor(name: string) {
    let store = stores.get(name)
    if (!store) { store = new Map(); stores.set(name, store) }
    const s = store
    return {
      async match(r: RequestInfo | URL) {
        const e = s.get(keyOf(r))
        return e ? new Response(e.bytes as Uint8Array<ArrayBuffer>, { headers: e.headers }) : undefined
      },
      async put(r: RequestInfo | URL, response: Response) {
        const bytes = new Uint8Array(await response.arrayBuffer())
        const key = keyOf(r)
        const previous = s.get(key)?.bytes.byteLength ?? 0
        if (opts.quotaBytes !== undefined && used() - previous + bytes.byteLength > opts.quotaBytes) {
          throw new DOMException('Quota exceeded', 'QuotaExceededError')
        }
        const headers: Record<string, string> = {}
        response.headers.forEach((v, k) => { headers[k] = v })
        s.set(key, { bytes, headers })
      },
      async delete(r: RequestInfo | URL) { return s.delete(keyOf(r)) },
      async keys() { return [...s.keys()].map(u => new Request(u)) },
    } as unknown as Cache
  }

  const api = {
    async open(name: string) { return cacheFor(name) },
    async delete(name: string) { return stores.delete(name) },
    seed(name: string, url: string, bytes: Uint8Array, headers: Record<string, string> = { 'content-length': String(bytes.byteLength) }) {
      cacheFor(name)
      stores.get(name)!.set(url, { bytes, headers })
    },
    urls(name: string) { return [...(stores.get(name)?.keys() ?? [])] },
    names() { return [...stores.keys()] },
  }
  return api as unknown as FakeCaches
}
