import { StorageFullError } from '../errors'
import type { DownloadBody, ModelFile, ModelSpec, ModelStore } from '../types'

export interface OpfsStoreOptions {
  /** Name of the file written last to mark a model as complete; `false` disables it. Defaults to `download-complete`. */
  marker?: string | false
  /** Root of the file system. Defaults to `navigator.storage.getDirectory`; `null` means no storage. */
  getDirectory?: (() => Promise<FileSystemDirectoryHandle>) | null
}

const errorName = (error: unknown) =>
  typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined

const isNotFound = (error: unknown) => errorName(error) === 'NotFoundError'
const isQuota = (error: unknown) => errorName(error) === 'QuotaExceededError'

/** `file.key`, or the last segment of the URL path, decoded and without the query. Internal. */
export function opfsFileName(file: ModelFile): string {
  const name = file.key ?? decodeURIComponent(new URL(file.url).pathname.split('/').pop() ?? '')
  if (name === '' || name === '.' || name === '..') {
    throw new TypeError(`Cannot derive a file name from ${file.url}: give the file a key`)
  }
  return name
}

/**
 * Throws a TypeError when two files of `model` would land on the same OPFS name, since the
 * second would overwrite the first. Runs before any network access. Internal.
 */
export function checkOpfsNames(model: ModelSpec): void {
  const seen = new Map<string, string>()
  for (const file of model.files) {
    const name = opfsFileName(file)
    const other = seen.get(name)
    if (other !== undefined) {
      throw new TypeError(
        `Model ${model.id}: ${other} and ${file.url} are both stored as "${name}" in OPFS. Set a different key on one of them.`,
      )
    }
    seen.set(name, file.url)
  }
}

/** `navigator.storage.getDirectory`, or null when absent or when reading it throws. */
function defaultGetDirectory(): (() => Promise<FileSystemDirectoryHandle>) | null {
  try {
    const storage = globalThis.navigator?.storage
    return storage && typeof storage.getDirectory === 'function' ? () => storage.getDirectory() : null
  } catch {
    return null
  }
}

async function collectBlob(body: DownloadBody): Promise<Blob> {
  const parts: Uint8Array[] = []
  for await (const chunk of body.chunks) parts.push(chunk)
  return new Blob(parts as Uint8Array<ArrayBuffer>[])
}

/**
 * Keeps model files in the Origin Private File System, streaming each one to disk so large
 * files are never held in memory. Layout: `<root>/<model.id>/<file name>`, plus a marker file
 * written by `markComplete`. Without OPFS, files are still returned as a Blob, just not kept.
 */
export function opfsStore(root: string, opts: OpfsStoreOptions = {}): ModelStore<Blob> {
  const getDirectory = opts.getDirectory !== undefined ? opts.getDirectory : defaultGetDirectory()
  const marker = opts.marker === undefined ? 'download-complete' : opts.marker
  const rootPath = root.split('/').filter(Boolean)

  /** The OPFS root, or null when there is none or it cannot be opened right now (private mode). */
  async function base(): Promise<FileSystemDirectoryHandle | null> {
    if (!getDirectory) return null
    try { return await getDirectory() } catch { return null }
  }

  /** Walks `path` from `start`; without `create`, a missing folder gives null. */
  async function walk(start: FileSystemDirectoryHandle, path: string[], create: boolean) {
    let dir = start
    try {
      for (const seg of path) dir = await dir.getDirectoryHandle(seg, { create })
    } catch (error) {
      if (!create && isNotFound(error)) return null
      throw error
    }
    return dir
  }

  /** The model folder for lookups: null when there is no storage or it does not exist. Throws on other errors. */
  async function findModelDir(modelId: string) {
    const start = await base()
    return start ? walk(start, [...rootPath, modelId], false) : null
  }

  async function sizeOf(dir: FileSystemDirectoryHandle, name: string): Promise<number> {
    return (await (await dir.getFileHandle(name)).getFile()).size
  }

  async function exists(dir: FileSystemDirectoryHandle, name: string): Promise<boolean> {
    try {
      await dir.getFileHandle(name)
      return true
    } catch (error) {
      if (isNotFound(error)) return false
      throw error
    }
  }

  /**
   * Streams `chunks` into `<dir>/<name>`. On any failure it aborts the writable and rethrows.
   * A file this call created is removed; a file that was already there keeps its previous
   * content, since a writable only commits on `close()`.
   */
  async function writeFile(dir: FileSystemDirectoryHandle, name: string, chunks: AsyncIterable<Uint8Array>) {
    const existed = await exists(dir, name)
    const handle = await dir.getFileHandle(name, { create: true })
    let writable: FileSystemWritableFileStream | undefined
    try {
      writable = await handle.createWritable()
      for await (const chunk of chunks) await writable.write(chunk as Uint8Array<ArrayBuffer>)
      await writable.close()
    } catch (error) {
      if (writable) await writable.abort().catch(() => {})
      if (!existed) await dir.removeEntry(name).catch(() => {})
      throw isQuota(error) ? new StorageFullError(error) : error
    }
    return handle
  }

  /** Removes the marker, so a model whose files are changing is never reported complete. */
  async function unmark(dir: FileSystemDirectoryHandle) {
    if (marker === false) return
    try {
      await dir.removeEntry(marker)
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
  }

  async function removeChild(parentPath: string[], name: string) {
    const start = await base()
    if (!start) return
    const parent = await walk(start, parentPath, false)
    if (!parent) return
    try {
      await parent.removeEntry(name, { recursive: true })
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
  }

  async function has(modelId: string, file: ModelFile): Promise<boolean> {
    if (file.bytes === undefined) return false
    try {
      const dir = await findModelDir(modelId)
      return dir ? (await sizeOf(dir, opfsFileName(file))) === file.bytes : false
    } catch {
      return false
    }
  }

  return {
    kind: 'opfs',
    has,
    async isComplete(model: ModelSpec) {
      try {
        const dir = await findModelDir(model.id)
        if (!dir) return false
        if (marker !== false) return await exists(dir, marker)
        for (const file of model.files) {
          // Without bytes, an empty file is what a crashed write leaves behind: not present.
          const size = await sizeOf(dir, opfsFileName(file))
          if (file.bytes === undefined ? size === 0 : size !== file.bytes) return false
        }
        return true
      } catch {
        return false
      }
    },
    async write(modelId, file, body) {
      const name = opfsFileName(file) // fails before reading the body
      const start = await base()
      if (!start) return collectBlob(body)
      const dir = (await walk(start, [...rootPath, modelId], true))!
      await unmark(dir)
      const handle = await writeFile(dir, name, body.chunks)
      return handle.getFile()
    },
    async markComplete(model) {
      if (marker === false) return
      const start = await base()
      if (!start) return
      const dir = (await walk(start, [...rootPath, model.id], true))!
      await writeFile(dir, marker, (async function* () { yield new TextEncoder().encode('ok') })())
    },
    async read(modelId, file) {
      try {
        const dir = await findModelDir(modelId)
        if (!dir) return null
        if (marker !== false && !(await exists(dir, marker))) return null
        const found = await (await dir.getFileHandle(opfsFileName(file))).getFile()
        // A declared size that does not match means the file is not the one asked for.
        if (file.bytes !== undefined && found.size !== file.bytes) return null
        // With no marker to vouch for it, an empty file without declared bytes is a crashed write.
        if (marker === false && file.bytes === undefined && found.size === 0) return null
        return found
      } catch {
        return null
      }
    },
    async remove(model) {
      await removeChild(rootPath, model.id)
    },
    async clear() {
      if (rootPath.length === 0) throw new TypeError('opfsStore: clear() needs a root folder; it would wipe the whole OPFS')
      await removeChild(rootPath.slice(0, -1), rootPath[rootPath.length - 1])
    },
  }
}
