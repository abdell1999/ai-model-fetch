# Changelog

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
- Typed errors: `HttpError`, `DownloadStalledError`, `SizeMismatchError`, `IntegrityError`, `StorageFullError`.
- Compatibility with data from earlier code: `key`, `marker: false`, entries without `Content-Length`.
- `model-fetch/vue`: the `useModel` composable.
- No runtime dependencies. `vue` is an optional peer dependency.
- Not included: resuming interrupted downloads.
