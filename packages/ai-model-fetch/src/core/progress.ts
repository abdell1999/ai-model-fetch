import type { ModelFile, ModelProgress } from '../types'

export interface ProgressTracker {
  /** Bytes of `file` received so far. Throttled to one report every 250 ms; the first one goes out at once. */
  onBytes(file: ModelFile, loadedInFile: number): void
  /** `file` is finished (downloaded or already stored) with `size` bytes. Always reports. */
  fileDone(file: ModelFile, size: number): void
  /** The whole model is finished. Always reports, with the last file. */
  done(): void
}

const INTERVAL_MS = 250

/**
 * Throttle shared by the tracker and `fetchModelFile`: returns true when an event may go out.
 * The first call passes at once, then at most one every 250 ms; `force` always passes.
 */
export function createThrottle(now: () => number = () => Date.now(), intervalMs = INTERVAL_MS): (force?: boolean) => boolean {
  let last = -Infinity
  return (force = false) => {
    const t = now()
    if (!force && t - last < intervalMs) return false
    last = t
    return true
  }
}

/**
 * Byte progress across the files of a model.
 *
 * `loaded`/`total` cover every file, stored ones included, and drive a progress bar. `total` is
 * the sum of the sizes known in advance, never below `loaded` (a file without `bytes`, or with a
 * wrong one, can push past it); when no file declares `bytes` it stays 0, so a UI can show an
 * indeterminate bar. `received`/`toReceive` count only what comes over the network, so
 * a time estimate is not thrown off by the files an earlier, interrupted install already kept.
 */
export function createProgressTracker(
  files: { file: ModelFile; cached: boolean }[],
  emit: (p: ModelProgress) => void,
  now: () => number = () => Date.now(),
): ProgressTracker {
  const cached = new Map(files.map((f) => [f.file, f.cached]))
  const isCached = (file: ModelFile) => cached.get(file) ?? files.find((f) => f.file.url === file.url)?.cached ?? false
  const known = files.reduce((sum, f) => sum + (f.file.bytes ?? 0), 0)
  const knownToReceive = files.reduce((sum, f) => sum + (f.cached ? 0 : f.file.bytes ?? 0), 0)

  let doneBytes = 0
  let doneReceived = 0
  let currentLoaded = 0
  let current: ModelFile | undefined
  const allow = createThrottle(now)

  function report(file: ModelFile): ModelProgress {
    const loaded = doneBytes + currentLoaded
    const received = doneReceived + (isCached(file) ? 0 : currentLoaded)
    return {
      loaded,
      total: known > 0 ? Math.max(known, loaded) : 0,
      received,
      toReceive: Math.max(knownToReceive, received),
      file,
    }
  }

  function send(file: ModelFile, force: boolean): void {
    if (allow(force)) emit(report(file))
  }

  return {
    onBytes(file, loadedInFile) {
      current = file
      currentLoaded = loadedInFile
      send(file, false)
    },
    fileDone(file, size) {
      current = file
      doneBytes += size
      if (!isCached(file)) doneReceived += size
      currentLoaded = 0
      send(file, true)
    },
    done() {
      const last = files.length > 0 ? files[files.length - 1].file : current
      if (!last) return
      currentLoaded = 0
      send(last, true)
    },
  }
}
