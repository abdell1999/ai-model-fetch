# Changelog

## 0.1.2 - 2026-12-16

- `install` on an installed model no longer downloads its files that have no `bytes`: the marker vouches for them. Installing again while offline used to remove the OPFS marker and leave a working model not installed. Files with `bytes` are still checked, and a damaged one is downloaded again.
- `opfsStore`: a file stored under the marker's name, or under a name with `/`, is refused with a `TypeError` before any download. The first was silently overwritten by the marker.
- `cacheStore`: when the reserved buffer turns out too small, it grows up to the known total instead of doubling past it, and if the browser refuses the bigger buffer, the chunks are joined at the end instead of throwing a `RangeError`.
- `fetchModelFile` returns the type of its store: `Uint8Array` without a store or with `cacheStore`, `Blob` with `opfsStore`.
- `ModelStore` gets an optional `check(model)`, called before any download.

## 0.1.1 - 2026-12-16

- `cacheStore`: a file whose size is known is now read into a buffer of exactly that size, so a multi-GB file is held in memory once, not twice. If the allocator refuses that size, the buffer is capped at 256 MiB and grows by doubling; if even that fails, the chunks are joined at the end. The result is always exactly the bytes read.
- The comments in the published `.d.ts` files are now in English.

## 0.1.0 - 2026-12-16

First release.

- `createModelManager`: `isInstalled`, `install`, `read`, `remove`, `clear` and `info` for models made of several files.
- `fetchModelFile`: download one file, with or without a store.
- `cacheStore` (Cache Storage, bytes in memory) and `opfsStore` (OPFS, streamed to disk, `Blob`), plus the public `ModelStore` interface for your own store.
- Progress for a model (`loaded`, `total`, `received`, `toReceive`, `file`), throttled to one event every 250 ms.
- Stall timeout (`stallMs`, 30 s by default), cancel with `AbortSignal`, and `fetch` with `credentials: 'omit'` plus your own `init`.
- Size check and incremental sha256 check while downloading.
- Concurrent `install` calls for the same model share one download; each caller can cancel on its own.
- An interrupted install keeps completed, validated files; a retry downloads only the missing or wrong ones.
- `remove` and `clear` cancel running installs and wait for them before deleting. Callers of those installs get an `AbortError`.
- OPFS: `install` rejects with a `TypeError`, before any download, when two files of a model would get the same file name. Set `key` to tell them apart.
- OPFS: a model id with `/` becomes nested folders. An empty id, or one with `.` or `..` segments, throws a `TypeError`.
- OPFS: writing a file removes the model's marker until the install finishes. A failed re-download keeps the earlier copy of the file. `read` returns `null` when `bytes` is set and the stored size differs.
- OPFS: relative file URLs are resolved against the page.
- Typed errors: `HttpError`, `DownloadStalledError`, `SizeMismatchError`, `IntegrityError`, `StorageFullError`.
- Compatibility with data from earlier code: `key`, `marker: false`, entries without `Content-Length`.
- `ai-model-fetch/vue`: the `useModel` composable. After an install it asks the store whether the model is installed.
- No runtime dependencies. `vue` is an optional peer dependency.
- Not included: resuming interrupted downloads.
