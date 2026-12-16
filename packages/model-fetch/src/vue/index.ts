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

  interface Job {
    id: string
    controller: AbortController
    promise: Promise<void>
  }
  let current: Job | null = null
  let queryId = 0
  let refreshFailed = false

  async function refresh(): Promise<void> {
    const spec = toValue(model)
    const mine = ++queryId
    try {
      const value = await manager.isInstalled(spec)
      if (mine !== queryId) return
      installed.value = value
      if (refreshFailed) {
        refreshFailed = false
        error.value = null
      }
    } catch (e) {
      if (mine !== queryId) return
      refreshFailed = true
      error.value = e
    }
  }

  /** Aborts a job and releases its state straight away, so a new install can start. */
  function detach(job: Job): void {
    job.controller.abort()
    if (current === job) {
      current = null
      installing.value = false
      progress.value = null
    }
  }

  function cancel(): void {
    if (current) detach(current)
  }

  function install(): Promise<void> {
    const spec = toValue(model)
    if (current) {
      if (current.id === spec.id) return current.promise
      detach(current)
    }
    const controller = new AbortController()
    const job = { id: spec.id, controller } as Job
    current = job
    installing.value = true
    error.value = null
    progress.value = null
    job.promise = (async () => {
      try {
        await manager.install(spec, {
          signal: controller.signal,
          onProgress: (p) => {
            if (current === job) progress.value = p
          },
        })
        if (current === job) {
          // A resolved install may have kept nothing (no Cache Storage, quota hit): ask the store.
          const mine = ++queryId
          const value = await manager.isInstalled(spec)
          if (current === job && mine === queryId) installed.value = value
        }
      } catch (e) {
        if (current === job && !isAbort(e)) error.value = e
      } finally {
        if (current === job) {
          current = null
          installing.value = false
          progress.value = null
        }
      }
    })()
    return job.promise
  }

  async function remove(): Promise<void> {
    const spec = toValue(model)
    cancel()
    try {
      await manager.remove(spec)
      if (toValue(model).id === spec.id) {
        queryId++
        installed.value = false
      }
    } catch (e) {
      error.value = e
    }
  }

  watch(
    () => toValue(model).id,
    (id, prev) => {
      if (prev !== undefined && current && current.id !== id) detach(current)
      installed.value = null
      error.value = null
      refreshFailed = false
      void refresh()
    },
    { immediate: true },
  )

  if (getCurrentScope()) onScopeDispose(cancel)

  return { installed, installing, progress, error, install, cancel, remove, refresh }
}
