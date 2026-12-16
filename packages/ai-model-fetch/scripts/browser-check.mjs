// Real-browser check: builds the package, serves it on 127.0.0.1 and drives the Chromium
// installed by Playwright through Cache Storage and OPFS. Not part of `test`.
// Usage: pnpm browser-check   (exit code 0 only if every check passed)
// Chromium: CHROMIUM_PATH if set, otherwise the one Playwright installed (`npx playwright-core install chromium`).
import { execFileSync, execSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, extname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const distDir = join(pkgDir, 'dist')

const SIZE = 8 * 1024 * 1024
const big = randomBytes(SIZE)
const bigSha = createHash('sha256').update(big).digest('hex')
const half = big.subarray(0, SIZE / 2)

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>ai-model-fetch check</title></head>
<body><script type="module">
import * as m from '/dist/index.js'
window.modelFetch = m
document.body.dataset.ready = '1'
</script></body></html>`

const MIME = { '.js': 'text/javascript; charset=utf-8', '.map': 'application/json', '.ts': 'text/plain' }

// ---------------------------------------------------------------- server

const sockets = new Set()
const timers = new Set()

function binHeaders(length) {
  return { 'content-type': 'application/octet-stream', 'content-length': String(length), 'cache-control': 'no-store' }
}

async function handle(req, res) {
  const path = new URL(req.url, 'http://127.0.0.1').pathname
  if (path === '/' || path === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    return res.end(PAGE)
  }
  if (path === '/big.bin') {
    res.writeHead(200, binHeaders(SIZE))
    return res.end(big)
  }
  if (path === '/slow.bin') {
    // 64 KiB every 50 ms: about 6.5 s for the whole file.
    res.writeHead(200, binHeaders(SIZE))
    let offset = 0
    const tick = () => {
      timers.delete(timer)
      if (res.destroyed) return
      const end = Math.min(offset + 64 * 1024, SIZE)
      res.write(big.subarray(offset, end))
      offset = end
      if (offset >= SIZE) return res.end()
      timer = setTimeout(tick, 50)
      timers.add(timer)
    }
    let timer = setTimeout(tick, 0)
    timers.add(timer)
    res.on('close', () => { clearTimeout(timer); timers.delete(timer) })
    return
  }
  if (path === '/cut.bin') {
    // Promises the whole file, sends half and drops the connection.
    res.writeHead(200, binHeaders(SIZE))
    res.write(half, () => {
      const t = setTimeout(() => { timers.delete(t); req.socket.destroy() }, 100)
      timers.add(t)
    })
    return
  }
  if (path === '/hang.bin') {
    // Promises the whole file, sends half and then never ends (closed on shutdown).
    res.writeHead(200, binHeaders(SIZE))
    res.write(half)
    return
  }
  if (path.startsWith('/dist/')) {
    const file = normalize(join(pkgDir, decodeURIComponent(path)))
    if (!file.startsWith(distDir + sep)) { res.writeHead(403); return res.end() }
    try {
      const data = await readFile(file)
      res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' })
      return res.end(data)
    } catch {
      res.writeHead(404)
      return res.end()
    }
  }
  res.writeHead(404)
  res.end()
}

function startServer() {
  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      console.error('server error', error)
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

function stopServer(server) {
  for (const t of timers) clearTimeout(t)
  timers.clear()
  for (const socket of sockets) socket.destroy()
  sockets.clear()
  return new Promise((resolve) => server.close(() => resolve()))
}

// ---------------------------------------------------------------- checks

const results = []

/** Runs one check. `fn` returns a failure reason, or nothing; it may call `note` to add detail to the OK line. */
async function check(name, fn) {
  let detail = ''
  const note = (text) => { detail = ` (${text})` }
  try {
    const reason = await fn(note)
    if (reason) {
      results.push(false)
      console.log(`FAIL ${name}: ${reason}`)
    } else {
      results.push(true)
      console.log(`OK ${name}${detail}`)
    }
  } catch (error) {
    results.push(false)
    console.log(`FAIL ${name}: ${error?.stack ?? error}`)
  }
}

async function load(page, base) {
  await page.goto(base + '/')
  await page.waitForFunction(() => document.body.dataset.ready === '1')
}

/** CHROMIUM_PATH if it exists, otherwise Playwright's own Chromium if installed, otherwise null. */
function findChromium() {
  const fromEnv = process.env.CHROMIUM_PATH
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  let bundled = null
  try { bundled = chromium.executablePath() } catch {}
  return bundled && existsSync(bundled) ? bundled : null
}

/** Builds with the pnpm running this script when there is one, otherwise through npx. */
function build() {
  const pm = process.env.npm_execpath
  if (pm && /pnpm/i.test(pm)) {
    if (/\.[cm]?js$/i.test(pm)) execFileSync(process.execPath, [pm, 'build'], { cwd: pkgDir, stdio: 'inherit' })
    else execFileSync(pm, ['build'], { cwd: pkgDir, stdio: 'inherit', shell: true })
  } else {
    execSync('npx -y pnpm@10 build', { cwd: pkgDir, stdio: 'inherit', shell: true })
  }
}

/** Number of entries in Cache Storage `mf-check` and in OPFS `mf-check` (null: the folder is gone). */
function storeContents(page) {
  return page.evaluate(async () => {
    const cache = (await caches.has('mf-check')) ? (await (await caches.open('mf-check')).keys()).length : 0
    let opfs = null
    try {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('mf-check')
      opfs = 0
      for await (const _ of dir.keys()) opfs++
    } catch (e) {
      if (e?.name !== 'NotFoundError') throw e
    }
    return { cache, opfs }
  })
}

/** Clears both stores (cache `mf-check`, OPFS root `mf-check`). */
function clearStores(page) {
  return page.evaluate(async () => {
    const m = await import('/dist/index.js')
    await m.createModelManager({ store: m.cacheStore('mf-check') }).clear()
    await m.createModelManager({ store: m.opfsStore('mf-check') }).clear()
  })
}

async function main() {
  const executablePath = findChromium()
  if (!executablePath) {
    console.log('FAIL no Chromium found: set CHROMIUM_PATH to a Chromium/Chrome executable, or run `npx playwright-core install chromium`')
    return 1
  }
  console.log('Building...')
  build()

  let server
  let browser
  try {
    server = await startServer()
    const base = `http://127.0.0.1:${server.address().port}`
    console.log(`Serving on ${base}, Chromium ${executablePath}`)
    browser = await chromium.launch({ executablePath, headless: true })
    const page = await browser.newPage()
    await load(page, base)
    await clearStores(page)

    const bigFile = { url: `${base}/big.bin`, bytes: SIZE, sha256: bigSha }

    for (const kind of ['cache', 'opfs']) {
      await check(`${kind}Store: install, reload, isInstalled and read 8 MB with the right hash`, async () => {
        const installed = await page.evaluate(async ({ kind, file }) => {
          const m = await import('/dist/index.js')
          const store = kind === 'cache' ? m.cacheStore('mf-check') : m.opfsStore('mf-check')
          const manager = m.createModelManager({ store })
          const model = { id: `big-${kind}`, files: [file] }
          let last = null
          await manager.install(model, { onProgress: (p) => { last = { loaded: p.loaded, total: p.total } } })
          return { installed: await manager.isInstalled(model), last }
        }, { kind, file: bigFile })
        if (!installed.installed) return 'isInstalled false right after install'
        if (!installed.last || installed.last.loaded !== SIZE) return `last progress ${JSON.stringify(installed.last)}`

        await page.reload()
        await page.waitForFunction(() => document.body.dataset.ready === '1')

        const after = await page.evaluate(async ({ kind, file }) => {
          const m = await import('/dist/index.js')
          const store = kind === 'cache' ? m.cacheStore('mf-check') : m.opfsStore('mf-check')
          const manager = m.createModelManager({ store })
          const model = { id: `big-${kind}`, files: [file] }
          const installed = await manager.isInstalled(model)
          const data = await manager.read(model, file)
          if (data === null) return { installed, data: null }
          const isBlob = data instanceof Blob
          const isBytes = data instanceof Uint8Array
          const buffer = isBlob ? await data.arrayBuffer() : data
          const digest = await crypto.subtle.digest('SHA-256', buffer)
          const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
          return { installed, isBlob, isBytes, size: isBlob ? data.size : data.byteLength, hex }
        }, { kind, file: bigFile })
        if (!after.installed) return 'isInstalled false after reload'
        if (after.data === null) return 'read returned null after reload'
        if (kind === 'cache' && !after.isBytes) return 'read did not return a Uint8Array'
        if (kind === 'opfs' && !after.isBlob) return 'read did not return a Blob'
        if (after.size !== SIZE) return `size ${after.size}, expected ${SIZE}`
        if (after.hex !== bigSha) return `sha256 ${after.hex}, expected ${bigSha}`
      })
    }

    await check('hang.bin with stallMs 2000: DownloadStalledError in under 5 s', async (note) => {
      const r = await page.evaluate(async (url) => {
        const m = await import('/dist/index.js')
        const manager = m.createModelManager({ store: m.cacheStore('mf-check'), stallMs: 2000 })
        const model = { id: 'hang', files: [{ url, bytes: 8 * 1024 * 1024 }] }
        const t0 = performance.now()
        try {
          await manager.install(model)
          return { ok: true }
        } catch (e) {
          return {
            ok: false,
            name: e?.name,
            message: String(e?.message),
            isStalled: e instanceof m.DownloadStalledError,
            ms: performance.now() - t0,
            installed: await manager.isInstalled(model),
          }
        }
      }, `${base}/hang.bin`)
      if (r.ok) return 'install resolved'
      if (!r.isStalled) return `got ${r.name}: ${r.message}`
      if (r.ms < 1500 || r.ms >= 5000) return `took ${Math.round(r.ms)} ms`
      if (r.installed) return 'model reported as installed'
      note(`stalled after ${Math.round(r.ms)} ms`)
    })

    await check('cut.bin in OPFS: error and no file left in the model folder', async (note) => {
      const r = await page.evaluate(async (url) => {
        const m = await import('/dist/index.js')
        const manager = m.createModelManager({ store: m.opfsStore('mf-check') })
        const model = { id: 'cut', files: [{ url, bytes: 8 * 1024 * 1024 }] }
        let error = null
        try {
          await manager.install(model)
        } catch (e) {
          error = { name: e?.name, message: String(e?.message) }
        }
        // Look at OPFS directly: mf-check/cut/cut.bin must not exist.
        const root = await navigator.storage.getDirectory()
        let entries = null
        try {
          const dir = await (await root.getDirectoryHandle('mf-check')).getDirectoryHandle('cut')
          entries = []
          for await (const name of dir.keys()) entries.push(name)
        } catch (e) {
          if (e?.name !== 'NotFoundError') throw e
        }
        return { error, entries, installed: await manager.isInstalled(model) }
      }, `${base}/cut.bin`)
      if (!r.error) return 'install resolved'
      if (r.entries && r.entries.includes('cut.bin')) return `cut.bin left in OPFS (entries: ${r.entries.join(', ')})`
      if (r.installed) return 'model reported as installed'
      note(`error ${r.error.name}: ${r.error.message}; folder entries: ${r.entries === null ? '(no folder)' : JSON.stringify(r.entries)}`)
    })

    await check('cancel halfway through slow big.bin: AbortError', async (note) => {
      const r = await page.evaluate(async ({ url, bytes, sha256 }) => {
        const m = await import('/dist/index.js')
        const manager = m.createModelManager({ store: m.opfsStore('mf-check') })
        const model = { id: 'slow', files: [{ url, bytes, sha256, key: 'big.bin' }] }
        const controller = new AbortController()
        let abortedAt = null
        const t0 = performance.now()
        try {
          await manager.install(model, {
            signal: controller.signal,
            onProgress: (p) => {
              if (abortedAt === null && p.loaded > 0) {
                abortedAt = p.loaded
                controller.abort()
              }
            },
          })
          return { ok: true, abortedAt }
        } catch (e) {
          const ms = performance.now() - t0
          // Give the abandoned run a moment to clean up before looking at OPFS.
          await new Promise((r) => setTimeout(r, 300))
          let entries = null
          try {
            const root = await navigator.storage.getDirectory()
            const dir = await (await root.getDirectoryHandle('mf-check')).getDirectoryHandle('slow')
            entries = []
            for await (const name of dir.keys()) entries.push(name)
          } catch (err) {
            if (err?.name !== 'NotFoundError') throw err
          }
          return {
            entries,
            ok: false,
            name: e?.name,
            isDomException: e instanceof DOMException,
            abortedAt,
            ms,
            installed: await manager.isInstalled(model),
          }
        }
      }, { url: `${base}/slow.bin`, bytes: SIZE, sha256: bigSha })
      if (r.ok) return `install resolved (aborted at ${r.abortedAt})`
      if (r.abortedAt === null) return `rejected before any progress: ${r.name}`
      if (r.name !== 'AbortError' || !r.isDomException) return `got ${r.name}`
      if (r.abortedAt >= SIZE) return 'abort came only after the whole file'
      if (r.installed) return 'model reported as installed'
      if (r.entries && r.entries.includes('big.bin')) return `partial big.bin left in OPFS (entries: ${r.entries.join(', ')})`
      note(`aborted at ${r.abortedAt} bytes, rejected after ${Math.round(r.ms)} ms`)
    })

    await check('clear() empties both stores', async (note) => {
      const before = await storeContents(page)
      await clearStores(page)
      const after = await storeContents(page)
      if (after.cache !== 0) return `Cache Storage still has ${after.cache} entries`
      if (after.opfs !== null && after.opfs !== 0) return `OPFS mf-check still has ${after.opfs} entries`
      note(`before: cache ${before.cache}, opfs ${before.opfs}; after: cache ${after.cache}, opfs ${after.opfs ?? 'gone'}`)
    })
  } finally {
    if (browser) await browser.close().catch((e) => console.error('closing browser:', e))
    if (server) await stopServer(server)
  }

  const failed = results.filter((ok) => !ok).length
  console.log(failed === 0 ? `All ${results.length} checks passed` : `${failed} of ${results.length} checks failed`)
  return failed === 0 ? 0 : 1
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error)
    process.exit(1)
  },
)
