interface FileNode { kind: 'file'; data: Uint8Array }
interface DirNode { kind: 'directory'; entries: Map<string, Node> }
type Node = FileNode | DirNode

export interface WriteCall { path: string; bytes: number }

export interface FakeOpfs {
  getDirectory: () => Promise<FileSystemDirectoryHandle>
  /** Flat map from file path (`a/b/c.bin`) to byte length. Directories are not listed. */
  tree(): Record<string, number>
  /** Paths of every directory below the root. */
  dirs(): string[]
  /** Every `write()` call on a writable, in order. */
  writes: WriteCall[]
  /** Every `abort()` call on a writable, by file path. */
  aborts: string[]
  /** Plants a file, creating the directories on the way. */
  seed(path: string, bytes: Uint8Array): void
}

const notFound = (name: string) => new DOMException(`${name} was not found`, 'NotFoundError')
const mismatch = (name: string) => new DOMException(`${name} is of the wrong kind`, 'TypeMismatchError')

/** Like the real API: an entry name cannot be empty, `.`, `..`, or contain a path separator. */
function checkName(name: string): void {
  if (name === '' || name === '.' || name === '..' || /[/\\]/.test(name)) {
    throw new TypeError(`Name is not allowed: ${JSON.stringify(name)}`)
  }
}

/**
 * In-memory Origin Private File System. Models the parts of the real API that ai-model-fetch uses:
 * NotFoundError / TypeMismatchError on lookups, TypeError on names that are empty, `.`, `..`
 * or contain a separator, writables that only commit on `close()` (an aborted one leaves the
 * file as it was),
 * `removeEntry` refusing non-empty directories without `recursive`, and a byte quota.
 */
export function fakeOpfs(opts: { quotaBytes?: number } = {}): FakeOpfs {
  const root: DirNode = { kind: 'directory', entries: new Map() }
  const writes: WriteCall[] = []
  const aborts: string[] = []
  let pending = 0

  function committed(dir: DirNode = root): number {
    let n = 0
    for (const node of dir.entries.values()) n += node.kind === 'file' ? node.data.byteLength : committed(node)
    return n
  }

  async function toBytes(data: unknown): Promise<Uint8Array> {
    if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer())
    if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0))
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
    throw new TypeError('fake OPFS write() only accepts BufferSource or Blob')
  }

  function fileHandle(parent: DirNode, name: string, path: string) {
    // Like the real API, a handle whose entry was removed (or replaced) no longer resolves.
    const resolve = (): FileNode => {
      const node = parent.entries.get(name)
      if (!node) throw notFound(name)
      if (node.kind !== 'file') throw mismatch(name)
      return node
    }
    return {
      kind: 'file' as const,
      name,
      async getFile() {
        const node = resolve()
        return new File([node.data as Uint8Array<ArrayBuffer>], name)
      },
      async createWritable() {
        resolve()
        const parts: Uint8Array[] = []
        let size = 0
        let state: 'open' | 'closed' | 'aborted' = 'open'
        const release = () => { pending -= size; size = 0 }
        return {
          async write(data: BufferSource | Blob) {
            if (state !== 'open') throw new TypeError('The stream is closed')
            const bytes = await toBytes(data)
            writes.push({ path, bytes: bytes.byteLength })
            if (opts.quotaBytes !== undefined && committed() + pending + bytes.byteLength > opts.quotaBytes) {
              throw new DOMException('Quota exceeded', 'QuotaExceededError')
            }
            parts.push(bytes)
            size += bytes.byteLength
            pending += bytes.byteLength
          },
          async close() {
            if (state !== 'open') throw new TypeError('The stream is closed')
            state = 'closed'
            const node = resolve()
            const data = new Uint8Array(size)
            let offset = 0
            for (const p of parts) { data.set(p, offset); offset += p.byteLength }
            release()
            node.data = data
          },
          async abort() {
            if (state === 'closed') throw new TypeError('The stream is closed')
            if (state === 'aborted') return
            state = 'aborted'
            aborts.push(path)
            release()
          },
        }
      },
    }
  }

  function dirHandle(node: DirNode, name: string, path: string): FileSystemDirectoryHandle {
    const child = (n: string) => (path ? `${path}/${n}` : n)
    const handle = {
      kind: 'directory' as const,
      name,
      async getDirectoryHandle(n: string, o: { create?: boolean } = {}) {
        checkName(n)
        let entry = node.entries.get(n)
        if (!entry) {
          if (!o.create) throw notFound(n)
          entry = { kind: 'directory', entries: new Map() }
          node.entries.set(n, entry)
        }
        if (entry.kind !== 'directory') throw mismatch(n)
        return dirHandle(entry, n, child(n))
      },
      async getFileHandle(n: string, o: { create?: boolean } = {}) {
        checkName(n)
        let entry = node.entries.get(n)
        if (!entry) {
          if (!o.create) throw notFound(n)
          entry = { kind: 'file', data: new Uint8Array(0) }
          node.entries.set(n, entry)
        }
        if (entry.kind !== 'file') throw mismatch(n)
        return fileHandle(node, n, child(n))
      },
      async removeEntry(n: string, o: { recursive?: boolean } = {}) {
        checkName(n)
        const entry = node.entries.get(n)
        if (!entry) throw notFound(n)
        if (entry.kind === 'directory' && entry.entries.size > 0 && !o.recursive) {
          throw new DOMException(`${n} is not empty`, 'InvalidModificationError')
        }
        node.entries.delete(n)
      },
    }
    return handle as unknown as FileSystemDirectoryHandle
  }

  function walk(visit: (path: string, node: Node) => void, dir: DirNode = root, prefix = '') {
    for (const [name, node] of dir.entries) {
      const path = prefix ? `${prefix}/${name}` : name
      visit(path, node)
      if (node.kind === 'directory') walk(visit, node, path)
    }
  }

  return {
    getDirectory: async () => dirHandle(root, '', ''),
    tree() {
      const out: Record<string, number> = {}
      walk((path, node) => { if (node.kind === 'file') out[path] = node.data.byteLength })
      return out
    },
    dirs() {
      const out: string[] = []
      walk((path, node) => { if (node.kind === 'directory') out.push(path) })
      return out
    },
    writes,
    aborts,
    seed(path, bytes) {
      const segs = path.split('/')
      const name = segs.pop()!
      let dir = root
      for (const seg of segs) {
        let next = dir.entries.get(seg)
        if (!next) { next = { kind: 'directory', entries: new Map() }; dir.entries.set(seg, next) }
        if (next.kind !== 'directory') throw mismatch(seg)
        dir = next
      }
      dir.entries.set(name, { kind: 'file', data: bytes.slice() })
    },
  }
}
