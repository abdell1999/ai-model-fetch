import { getCurrentScope, onScopeDispose, ref, shallowRef, toValue, watch } from 'vue'
import type { MaybeRefOrGetter, Ref } from 'vue'
import type { ModelManager } from '../core/manager'
import type { ModelProgress, ModelSpec } from '../types'

export interface UseModelReturn {
  /** `null` until the first query finishes. */
  installed: Ref<boolean | null>
  installing: Ref<boolean>
  progress: Ref<ModelProgress | null>
  /** Last failure. Cancelling is not a failure. */
  error: Ref<unknown>
  /** Never rejects: read `error`. Calling it while installing returns the running promise. */
  install(): Promise<void>
  cancel(): void
  remove(): Promise<void>
  refresh(): Promise<void>
}

function isAbort(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'AbortError'
}

export function useModel<R>(manager: ModelManager<R>, model: MaybeRefOrGetter<ModelSpec>): UseModelReturn {
  const installed = ref<boolean | null>(null)
  const installing = ref(false)
  const progress = shallowRef<ModelProgress | null>(null)
  const error = ref<unknown>(null)

  let controller: AbortController | null = null
  let running: Promise<void> | null = null
  let queryId = 0

  async function refresh(): Promise<void> {
    const spec = toValue(model)
    const mine = ++queryId
    try {
      const value = await manager.isInstalled(spec)
      if (mine === queryId) installed.value = value
    } catch (e) {
      if (mine === queryId) error.value = e
    }
  }

  function cancel(): void {
    controller?.abort()
  }

  function install(): Promise<void> {
    if (running) return running
    const spec = toValue(model)
    const own = new AbortController()
    controller = own
    installing.value = true
    error.value = null
    progress.value = null
    const job = (async () => {
      try {
        await manager.install(spec, {
          signal: own.signal,
          onProgress: (p) => {
            if (controller === own) progress.value = p
          },
        })
        if (toValue(model).id === spec.id) installed.value = true
      } catch (e) {
        if (!isAbort(e)) error.value = e
      } finally {
        if (controller === own) controller = null
        running = null
        installing.value = false
        progress.value = null
      }
    })()
    running = job
    return job
  }

  async function remove(): Promise<void> {
    const spec = toValue(model)
    try {
      await manager.remove(spec)
      if (toValue(model).id === spec.id) installed.value = false
    } catch (e) {
      error.value = e
    }
  }

  watch(
    () => toValue(model).id,
    (_id, prev) => {
      if (prev !== undefined) cancel()
      installed.value = null
      void refresh()
    },
    { immediate: true },
  )

  if (getCurrentScope()) onScopeDispose(cancel)

  return { installed, installing, progress, error, install, cancel, remove, refresh }
}
