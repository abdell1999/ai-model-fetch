import type { DownloadBody, ModelFile, ModelSpec, ModelStore } from '../types'

export interface CacheStoreOptions {
  /** Cache Storage to use. Defaults to `globalThis.caches`; `null` means no storage. */
  caches?: CacheStorage | null
}

const keyOf = (file: ModelFile) => file.key ?? file.url

function parseLength(value: string | null): number | null {
  const n = value === null ? NaN : Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

/** Size tried when the exact `total` is refused by the allocator (only for totals above it). The exact size is always tried first. */
const MAX_PREALLOC = 256 * 1024 * 1024

/** `new Uint8Array(size)`, or null when the allocator refuses it. */
function tryAlloc(size: number): Uint8Array | null {
  try {
    return new Uint8Array(size)
  } catch (error) {
    if (error instanceof RangeError) return null
    throw error
  }
}

/**
 * Reads the body into one buffer. When the size is known it tries to reserve exactly `total`
 * bytes (so a multi-GB file is held once, never twice), then `min(total, MAX_PREALLOC)`, then
 * falls back to joining chunks. A buffer that turns out too small grows by doubling, but not
 * past `total` while the body still fits in it; if the allocator refuses to grow, the bytes read
 * so far become the first chunk to join. The result is always exactly the size of what was read.
 * `alloc` is injectable for tests. Internal.
 */
export async function collect(body: DownloadBody, alloc: (size: number) => Uint8Array | null = tryAlloc): Promise<Uint8Array> {
  const total = body.total
  const known = total !== null && Number.isFinite(total) && total >= 0
  let out: Uint8Array | null = null
  if (known) {
    out = alloc(total)
    if (!out && total > MAX_PREALLOC) out = alloc(MAX_PREALLOC)
  }
  let loaded = 0
  // Chunks to join at the end, once there is no single buffer (`out` is null).
  const parts: Uint8Array[] = []
  for await (const chunk of body.chunks) {
    if (out && loaded + chunk.byteLength > out.byteLength) {
      const needed = loaded + chunk.byteLength
      let size = Math.max(out.byteLength * 2, needed)
      if (known && needed <= total && size > total) size = total
      const grown = alloc(size)
      if (grown) {
        grown.set(out.subarray(0, loaded))
        out = grown
      } else {
        parts.push(out.subarray(0, loaded))
        out = null
      }
    }
    if (out) out.set(chunk, loaded)
    else parts.push(chunk)
    loaded += chunk.byteLength
  }
  if (out) return loaded === out.byteLength ? out : out.slice(0, loaded)
  const joined = new Uint8Array(loaded)
  let offset = 0
  for (const part of parts) { joined.set(part, offset); offset += part.byteLength }
  return joined
}

/** `globalThis.caches`, or null when absent or when reading the getter throws (sandboxed iframe, opaque origin). */
function defaultStorage(): CacheStorage | null {
  try {
    return typeof globalThis.caches === 'undefined' ? null : globalThis.caches
  } catch {
    return null
  }
}

/**
 * Keeps model files in Cache Storage (works in workers). Without storage (insecure context,
 * `caches: null`) or when the quota is full, files are still returned, just not kept.
 */
export function cacheStore(name: string, opts: CacheStoreOptions = {}): ModelStore<Uint8Array> {
  // Undefined means the default: look `caches` up on each call, not when the store was created.
  const getStorage = (): CacheStorage | null => (opts.caches !== undefined ? opts.caches : defaultStorage())
  let warned = false

  async function open(): Promise<Cache | null> {
    const storage = getStorage()
    if (!storage) return null
    try { return await storage.open(name) } catch { return null }
  }

  async function has(_modelId: string, file: ModelFile): Promise<boolean> {
    const cache = await open()
    if (!cache) return false
    try {
      const hit = await cache.match(keyOf(file))
      if (!hit) return false
      if (file.bytes === undefined) return true
      const length = parseLength(hit.headers.get('content-length'))
      if (length === null) return true // older entry without Content-Length: read() checks the body
      if (length === file.bytes) return true
      await cache.delete(keyOf(file))
      return false
    } catch {
      return false
    }
  }

  return {
    kind: 'cache',
    has,
    async isComplete(model: ModelSpec) {
      for (const file of model.files) if (!(await has(model.id, file))) return false
      return true
    },
    async write(_modelId, file, body) {
      const bytes = await collect(body) // throws here when the body fails validation: nothing stored
      const cache = await open()
      if (cache) {
        try {
          await cache.put(keyOf(file), new Response(bytes as Uint8Array<ArrayBuffer>, {
            headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.byteLength) },
          }))
        } catch (error) {
          if (!warned) {
            warned = true
            console.warn(`Could not keep ${keyOf(file)} in the model cache:`, error)
          }
        }
      }
      return bytes
    },
    async markComplete() {},
    async read(_modelId, file) {
      const cache = await open()
      if (!cache) return null
      try {
        const hit = await cache.match(keyOf(file))
        if (!hit) return null
        const bytes = new Uint8Array(await hit.arrayBuffer())
        if (file.bytes !== undefined && bytes.byteLength !== file.bytes) {
          await cache.delete(keyOf(file))
          return null
        }
        return bytes
      } catch {
        return null
      }
    },
    async remove(model) {
      const cache = await open()
      if (!cache) return
      await Promise.all(model.files.map(file => cache.delete(keyOf(file)).catch(() => false)))
    },
    async clear() {
      const storage = getStorage()
      if (!storage) return
      try { await storage.delete(name) } catch { /* nothing to clear */ }
    },
  }
}
