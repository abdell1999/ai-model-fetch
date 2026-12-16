# ai-model-fetch

Download large AI model files in the browser, check them, and keep them for the next visit. No runtime dependencies.

It covers progress, a timeout for downloads that stop receiving data, cancel, size and sha256 checks, and "is this model installed?" for models made of several files. It stores files in Cache Storage or in the Origin Private File System (OPFS). It does not load or run models. You get bytes or a `Blob`.

It works in a page, a Web Worker, an offscreen document and an extension page.

## Install

```sh
npm install ai-model-fetch
```

ESM only. Node 20 or later for tooling. `vue` (3.4 or later) is an optional peer dependency, needed only for `ai-model-fetch/vue`.

## Quick start

A model is a list of files. Create a manager with a store, then install.

```ts
import { cacheStore, createModelManager } from 'ai-model-fetch'
import type { ModelSpec } from 'ai-model-fetch'

const model: ModelSpec = {
  id: 'voice-en',
  files: [
    { url: 'https://example.com/voice-en.onnx', bytes: 63_201_294, sha256: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08' },
    { url: 'https://example.com/voice-en.onnx.json', bytes: 4_812 },
  ],
}

const models = createModelManager({ store: cacheStore('my-models-v1') })

if (!(await models.isInstalled(model))) {
  const controller = new AbortController()
  await models.install(model, {
    signal: controller.signal,
    onProgress: ({ loaded, total }) => console.log(`${loaded} / ${total}`),
  })
}

const bytes = await models.read(model, model.files[0]) // Uint8Array | null
```

With OPFS the files are streamed to disk and never held in memory. `read` returns a `Blob`.

```ts
import { createModelManager, opfsStore } from 'ai-model-fetch'

const models = createModelManager({ store: opfsStore('models') })
await models.install(model)
const blob = await models.read(model, model.files[0]) // Blob | null
```

### Files and models

```ts
interface ModelFile { url: string; bytes?: number; sha256?: string; key?: string }
interface ModelSpec { id: string; files: readonly ModelFile[] }
```

- `bytes` is the exact size. While downloading, the download fails as soon as more bytes arrive than declared, and fails at the end if fewer arrive. `Content-Length` is used only for progress and to size the buffer. A download is validated only against `bytes`.
- `sha256` is a hex string. It is checked at the end of the download. A mismatch throws `IntegrityError` and nothing is kept.
- `key` is the name the file is stored under. The default is the URL for the cache store, and the last segment of the URL path (decoded, no query) for OPFS. A relative URL is resolved against the page. If an OPFS name cannot be derived from the URL, give the file a `key`.
- With OPFS, two files of one model cannot share a name. For example, `unet/model.onnx` and `vae_decoder/model.onnx` would both be stored as `model.onnx`. `install` rejects with a `TypeError` before it downloads anything. Set `key` on one of them.
- A model is installed only when all its files are present.

### Manager

```
createModelManager({ store, stallMs?, fetch?, init? })
```

| Option | Default | Meaning |
| --- | --- | --- |
| `store` | required | `cacheStore(...)`, `opfsStore(...)`, or your own `ModelStore`. |
| `stallMs` | `30000` | Milliseconds without data before the download fails with `DownloadStalledError`. `0` turns it off. |
| `fetch` | global `fetch` | A replacement, for tests or special environments. |
| `init` | none | `RequestInit` merged over `{ credentials: 'omit' }` for every request. |

Methods:

- `isInstalled(model)`: no network. `true` when every file is stored and valid. With OPFS and a marker, it only checks that the marker exists.
- `install(model, { signal?, onProgress? })`: downloads what is missing.
- `read(model, file)`: the stored file, or `null`.
- `remove(model)`: deletes the model's files. If an install of the model is running, it is cancelled first and `remove` waits for it to stop. Callers of that install get an `AbortError`.
- `clear()`: deletes everything in the store (the whole cache, or the store's root folder). It cancels every running install first, in the same way.
- `info(model)`: `{ installed, bytes, missing }`. `bytes` adds up only the declared sizes, so it is a lower bound. `missing` lists the files that are not stored.

Files are downloaded one after another, not in parallel.

### Progress

`onProgress` receives `{ loaded, total, received, toReceive, file }`.

- `loaded` and `total` cover the whole model, including files that were already stored. Use them for a progress bar.
- `received` and `toReceive` count only what comes over the network. Use them to estimate time when an earlier install was interrupted and some files are already there.
- `total` is the sum of the declared `bytes`, and never below `loaded`. When no file declares `bytes`, `total` is `0`: show an indeterminate bar.
- Events are throttled to at most one every 250 ms. The event after each finished file and the final event always fire.

### Cancel and concurrent installs

Pass an `AbortSignal` to `install`. Cancelling rejects with a `DOMException` named `AbortError`, even if a read is pending. A cancelled install keeps nothing from the file that was in progress.

If `install` is called again for the same model while one is running, both calls share one download and both get progress events. Each caller can cancel on its own: the download stops only when every caller has cancelled.

If an install fails or is cancelled, files that were completed and validated are kept. The next `install` downloads only the missing or wrong files.

## One file: `fetchModelFile`

For apps that handle files one by one, or that want the bytes even when nothing can be stored.

```ts
import { cacheStore, fetchModelFile } from 'ai-model-fetch'

const file = { url: 'https://example.com/lama.onnx', bytes: 208_044_816 }
const data = await fetchModelFile(file, {
  store: cacheStore('my-models-v1'),
  onProgress: (loaded, total) => console.log(loaded, total), // total is number | null
})
// data is a Uint8Array: the result type follows the store (Blob with opfsStore).
```

- Without a `store`, it downloads and returns a `Uint8Array`.
- With `cacheStore`, a file already stored (and valid) is returned without network access.
- With `opfsStore`, pass `modelId`: the file goes in `<root>/<modelId>/`. Without it, `fetchModelFile` throws a `TypeError`.
- Other options: `signal`, `stallMs`, `fetch`, `init`, same as above.
- `onProgress(loaded, total | null)` uses the same 250 ms throttle. `total` is `null` while the size is unknown. The final event always has `loaded === total`, so `total` can go from `null` to a number at the end.
- It returns the bytes whether or not they could be stored.

OPFS and the default marker do not work together here. The marker belongs to the whole model, and a single-file call never writes it, so a stored file is never read back: `fetchModelFile` downloads every time. With OPFS, use `marker: false` for `fetchModelFile`. For models with several files, use `createModelManager`.

```ts
import { fetchModelFile, opfsStore } from 'ai-model-fetch'

const store = opfsStore('models', { marker: false })
const blob = await fetchModelFile(file, { store, modelId: 'lama' })
```

With OPFS, a file is only read back if it declares `bytes` and the stored size matches.

## Vue

```ts
import { useModel } from 'ai-model-fetch/vue'

const { installed, installing, progress, error, install, cancel, remove, refresh } = useModel(models, model)
```

`model` can be a value, a ref or a getter. All returned state is reactive.

- `installed`: `null` until the first check finishes, then `true` or `false`. After `install()` it asks the store again, so it stays `false` if nothing could be kept (no Cache Storage, or a full quota).
- `installing`, `progress` (the same object as `onProgress`, or `null`), `error`.
- `install()` never rejects: read `error`. Calling it while installing returns the running promise.
- `cancel()` stops the install. Cancelling is not a failure, so `error` stays `null`. The install is also cancelled when the component or effect scope is disposed.
- `remove()` cancels any install and deletes the model. `refresh()` checks again.
- When the model's `id` changes, the running install is cancelled and the state is checked again.

## Stores

### `cacheStore(name, { caches? })`

Uses Cache Storage (works in workers). Each file is read into memory, then put in the cache. When the size is known the buffer is allocated at exactly that size, so a large file is held once. If the browser refuses that size, the buffer starts at 256 MiB and grows by doubling. Files are returned as `Uint8Array`.

- The file is stored with a `Content-Length` header. If `bytes` is set, `has` compares the two. If they differ, the entry is deleted and the file counts as missing. Without `bytes`, there is no comparison and any entry counts as present.
- Entries without `Content-Length` (written by older code) count as present. Their size is checked when they are read, if `bytes` is set.
- If the cache is full, the file is still returned and a warning is logged once. The model is not installed.

### `opfsStore(root, { marker?, getDirectory? })`

Uses OPFS. Layout: `<root>/<model.id>/<file name>`. `root` can be `''` (the OPFS root) or a path like `'a/b'`. Each file is streamed to disk and returned as a `Blob`.

A `model.id` with `/`, like `onnx-community/whisper-base`, becomes nested folders: `<root>/onnx-community/whisper-base/`. Empty segments are ignored. `remove` deletes only the last folder. An id that is empty, or that has a `.` or `..` segment, throws a `TypeError`.

- By default a file named `download-complete` is written after the last file. The model is installed when it exists. Set `marker` to another name, or to `false` to turn it off. A model file stored under the marker's name, or under a name with `/`, is refused with a `TypeError` before anything is downloaded.
- With `marker: false`, the model is installed when every file is there and has the declared size. A file with no `bytes` counts as present only if it is not empty. A file that is legitimately empty needs `bytes: 0`.
- With the marker, `isInstalled` only needs the marker. `read` needs the marker too, and if `bytes` is set the stored size must match it. `install` and `info().missing` compare each file's size with `bytes`, and a file without `bytes` counts as missing, so it is downloaded again. Installing again offline fails, but the model stays installed. If the connection drops in the middle of such a file, the old copy stays but the model reports not installed until an install finishes, so call `isInstalled` before `install`.
- Writing any file of a model first deletes the model's marker. A model that is being installed again reports not installed until the install finishes.
- When an install is interrupted, completed and validated files stay. A partial new file is removed. A file that was already there keeps its previous content. The marker is not written. A retry downloads only the missing or wrong files. A file that declares no `bytes` cannot be checked cheaply, so it is downloaded again.
- A full disk throws `StorageFullError` (it wraps the `QuotaExceededError`).
- `clear()` on `opfsStore('')` throws. It would wipe the whole OPFS. Use `remove(model)` for one model, or a named root.

### No storage

If `caches` or OPFS is not available (sandboxed iframes, some private modes), both stores degrade to no storage. Downloads still work and files are returned, but nothing is saved: `isInstalled` is `false`. For `fetchModelFile` this is the way to get bytes anyway. You can force it with `cacheStore(name, { caches: null })` or `opfsStore(root, { getDirectory: null })`. The default storage is looked up on each call, so stores can be created at module level.

### Your own store

`ModelStore<R>` is a small public interface (`has`, `isComplete`, `write`, `markComplete`, `read`, `remove`, `clear`, and an optional `check`). Implement it to keep files somewhere else. `check(model)` runs before any download and throws when the model cannot be stored as described.

Its `kind` is `'cache'` or `'opfs'`. Pick the one that matches how your store names files. With `'opfs'`, the manager expects a folder per model: it checks that file names do not repeat, and `fetchModelFile` needs a `modelId`. With `'cache'`, files are keyed by URL or `key`.

## Errors

All are exported and have `name` set to the class name.

| Error | When | Fields |
| --- | --- | --- |
| `HttpError` | The response is not OK. | `url`, `status` |
| `DownloadStalledError` | No data for `stallMs`. | `url`, `ms` |
| `SizeMismatchError` | More or fewer bytes than `bytes`. | `url`, `expected`, `actual` |
| `IntegrityError` | The sha256 does not match. | `url` |
| `StorageFullError` | OPFS ran out of space. | `cause` |
| `DOMException` `AbortError` | The call was cancelled. | |

A proxy that answers `200` with an HTML page fails the size check when `bytes` is set, or the sha256 check when only `sha256` is set. Nothing is stored.

A cut connection is not a library error. Chromium surfaces a plain `TypeError` (network error).

## Compatibility with existing data

If files were already saved by earlier code, you can point the stores at them, so nothing is downloaded again. Use `key` to match the old names and `root`, `marker` and the cache name to match the old location.

OPFS root folder, file names with `__` and a `download-complete` marker:

```ts
import { createModelManager, opfsStore } from 'ai-model-fetch'

// Files live in <OPFS root>/supertonic-3/, named like "onnx__tts.json".
const models = createModelManager({ store: opfsStore('') })
const model = {
  id: 'supertonic-3',
  files: [
    { url: 'https://example.com/onnx/tts.json', key: 'onnx__tts.json', bytes: 8_253 },
    { url: 'https://example.com/onnx/vocoder.onnx', key: 'onnx__vocoder.onnx', bytes: 101_424_195 },
  ],
}
```

Set `bytes` on these files. `install` only skips a stored file when its size matches `bytes`, so without `bytes` every `install` downloads them again.

A folder per model with no marker:

```ts
import { createModelManager, opfsStore } from 'ai-model-fetch'

// Files live in <OPFS root>/piper-custom/<voiceId>/model.onnx and model.onnx.json.
const models = createModelManager({ store: opfsStore('piper-custom', { marker: false }) })
const voice = {
  id: 'my-voice',
  files: [
    { url: 'https://example.com/model.onnx', key: 'model.onnx' },
    { url: 'https://example.com/model.onnx.json', key: 'model.onnx.json' },
  ],
}
```

Without `bytes`, these files count as present only if they are not empty.

An existing cache, with entries stored under their own URLs:

```ts
import { cacheStore, createModelManager } from 'ai-model-fetch'

const models = createModelManager({ store: cacheStore('my-existing-cache-v1') })
const voice = {
  id: 'en_US-lessac',
  files: [
    {
      url: 'https://cdn.example.com/en_US-lessac.onnx',
      key: 'https://app.invalid/piper/models/en_US-lessac/model.onnx', // the URL used as cache key before
    },
  ],
}
```

Old entries have no `Content-Length`, so they count as present. If `bytes` is set, their size is checked on `read`. The sha256 is not recomputed for stored files.

## Limits in 0.1

- Interrupted downloads are not resumed. A file that was cut starts again from zero. Files that were finished are kept.
- Files download one at a time.
- The sha256 is checked while downloading, not when reading stored files.

## Development

```sh
pnpm install
pnpm test
pnpm build
pnpm lint
pnpm -C packages/ai-model-fetch browser-check
```

`browser-check` runs the real library in Chromium with real Cache Storage and OPFS. It needs `CHROMIUM_PATH` pointing to a Chromium binary, or a Playwright Chromium install.

## License

MIT
