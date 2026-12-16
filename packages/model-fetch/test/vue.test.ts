import { describe, expect, it } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import type { ModelManager } from '../src/core/manager'
import type { ModelProgress, ModelSpec } from '../src/types'
import { useModel } from '../src/vue'

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
  await nextTick()
}

function deferred<T = void>() {
  let resolve!: (v?: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res as (v?: T) => void
    reject = rej
  })
  return { promise, resolve, reject }
}

const spec = (id: string): ModelSpec => ({ id, files: [{ url: `https://x/${id}.bin` }] })

function fakeManager(ignoreAbort = false) {
  const queries: Array<{ id: string; d: ReturnType<typeof deferred<boolean>> }> = []
  const installs: Array<{
    signal?: AbortSignal
    onProgress?: (p: ModelProgress) => void
    d: ReturnType<typeof deferred<void>>
  }> = []
  const removes: Array<ReturnType<typeof deferred<void>>> = []
  const manager = {
    isInstalled(m: ModelSpec) {
      const d = deferred<boolean>()
      queries.push({ id: m.id, d })
      return d.promise
    },
    install(_m: ModelSpec, opts: { signal?: AbortSignal; onProgress?: (p: ModelProgress) => void } = {}) {
      const d = deferred()
      installs.push({ ...opts, d })
      if (!ignoreAbort) opts.signal?.addEventListener('abort', () => d.reject(new DOMException('cancelled', 'AbortError')))
      return d.promise
    },
    remove() {
      const d = deferred()
      removes.push(d)
      return d.promise
    },
  } as unknown as ModelManager<unknown>
  return { manager, queries, installs, removes }
}

const progress = (loaded: number): ModelProgress => ({
  loaded,
  total: 100,
  received: loaded,
  toReceive: 100,
  file: { url: 'u' },
})

describe('useModel', () => {
  it('starts as null and resolves from isInstalled', async () => {
    const { manager, queries } = fakeManager()
    const m = useModel(manager, spec('a'))
    expect(m.installed.value).toBeNull()
    queries[0].d.resolve(false)
    await flush()
    expect(m.installed.value).toBe(false)
  })

  it('install sets installing and progress, then installed', async () => {
    const { manager, queries, installs } = fakeManager()
    const m = useModel(manager, spec('a'))
    queries[0].d.resolve(false)
    await flush()
    const p = m.install()
    expect(m.installing.value).toBe(true)
    expect(m.install()).toBe(p)
    installs[0].onProgress?.(progress(40))
    expect(m.progress.value?.loaded).toBe(40)
    installs[0].d.resolve()
    await flush()
    expect(queries).toHaveLength(2) // asks the store once the install is done
    queries[1].d.resolve(true)
    await p
    expect(m.installed.value).toBe(true)
    expect(m.installing.value).toBe(false)
    expect(m.progress.value).toBeNull()
    expect(m.error.value).toBeNull()
  })

  it('stores a failure in error without rejecting', async () => {
    const { manager, installs } = fakeManager()
    const m = useModel(manager, spec('a'))
    const p = m.install()
    const boom = new Error('boom')
    installs[0].d.reject(boom)
    await p
    expect(m.error.value).toBe(boom)
    expect(m.installing.value).toBe(false)
  })

  it('cancel is not an error', async () => {
    const { manager, installs } = fakeManager()
    const m = useModel(manager, spec('a'))
    const p = m.install()
    m.cancel()
    await p
    expect(installs[0].signal?.aborted).toBe(true)
    expect(m.installing.value).toBe(false)
    expect(m.error.value).toBeNull()
  })

  it('re-queries when the model id changes and ignores stale results', async () => {
    const { manager, queries } = fakeManager()
    const model = ref(spec('a'))
    const m = useModel(manager, model)
    model.value = spec('b')
    await flush()
    expect(queries.map((q) => q.id)).toEqual(['a', 'b'])
    queries[1].d.resolve(true)
    await flush()
    queries[0].d.resolve(false)
    await flush()
    expect(m.installed.value).toBe(true)
  })

  it('cancels a running install when the id changes', async () => {
    const { manager, installs } = fakeManager()
    const model = ref(spec('a'))
    const m = useModel(manager, () => model.value)
    const p = m.install()
    model.value = spec('b')
    await flush()
    await p
    expect(installs[0].signal?.aborted).toBe(true)
    expect(m.installing.value).toBe(false)
  })

  it('stopping the scope aborts the install', async () => {
    const { manager, installs } = fakeManager()
    const scope = effectScope()
    const m = scope.run(() => useModel(manager, spec('a')))!
    const p = m.install()
    scope.stop()
    await p
    expect(installs[0].signal?.aborted).toBe(true)
  })

  it('remove sets installed false and errors go to error', async () => {
    const { manager, removes } = fakeManager()
    const m = useModel(manager, spec('a'))
    const p = m.remove()
    removes[0].resolve()
    await p
    expect(m.installed.value).toBe(false)
    const p2 = m.remove()
    const boom = new Error('x')
    removes[1].reject(boom)
    await p2
    expect(m.error.value).toBe(boom)
  })

  it('refresh re-queries', async () => {
    const { manager, queries } = fakeManager()
    const m = useModel(manager, spec('a'))
    queries[0].d.resolve(false)
    await flush()
    const p = m.refresh()
    queries[1].d.resolve(true)
    await p
    expect(m.installed.value).toBe(true)
  })

  it('same tick: switching id then install keeps the new install alive', async () => {
    const { manager, installs, queries } = fakeManager()
    const model = ref(spec('a'))
    const m = useModel(manager, model)
    model.value = spec('b')
    const p = m.install()
    await flush()
    expect(installs[0].signal?.aborted).toBe(false)
    expect(m.installing.value).toBe(true)
    installs[0].d.resolve()
    await flush()
    expect(queries.at(-1)!.id).toBe('b')
    queries.at(-1)!.d.resolve(true)
    await p
    expect(m.installed.value).toBe(true)
  })

  it('after a mid-install id change, install for the new model starts a new job', async () => {
    const { manager, installs, queries } = fakeManager(true)
    const model = ref(spec('a'))
    const m = useModel(manager, model)
    const pa = m.install()
    model.value = spec('b')
    await flush()
    const pb = m.install()
    expect(installs).toHaveLength(2)
    expect(installs[0].signal?.aborted).toBe(true)
    expect(installs[1].signal?.aborted).toBe(false)
    installs[0].d.resolve()
    installs[1].d.resolve()
    await flush()
    expect(queries.at(-1)!.id).toBe('b')
    queries.at(-1)!.d.resolve(true)
    await Promise.all([pa, pb])
    expect(m.installed.value).toBe(true)
  })

  it('a stale job error does not surface for the new model', async () => {
    const { manager, installs } = fakeManager(true)
    const model = ref(spec('a'))
    const m = useModel(manager, model)
    const pa = m.install()
    model.value = spec('b')
    await flush()
    installs[0].d.reject(new Error('late'))
    await pa
    expect(m.error.value).toBeNull()
  })

  it('remove during an install cancels it and installed ends false', async () => {
    const { manager, installs, removes } = fakeManager()
    const m = useModel(manager, spec('a'))
    const pi = m.install()
    const pr = m.remove()
    expect(installs[0].signal?.aborted).toBe(true)
    removes[0].resolve()
    await Promise.all([pi, pr])
    expect(m.installed.value).toBe(false)
  })

  it('an older refresh cannot overwrite a finished install', async () => {
    const { manager, queries, installs } = fakeManager()
    const m = useModel(manager, spec('a'))
    const pi = m.install()
    installs[0].d.resolve()
    await flush()
    queries[1].d.resolve(true)
    await pi
    queries[0].d.resolve(false)
    await flush()
    expect(m.installed.value).toBe(true)
  })

  it('a successful refresh clears an earlier refresh error', async () => {
    const { manager, queries } = fakeManager()
    const m = useModel(manager, spec('a'))
    queries[0].d.reject(new Error('q'))
    await flush()
    expect(m.error.value).not.toBeNull()
    const p = m.refresh()
    queries[1].d.resolve(true)
    await p
    expect(m.error.value).toBeNull()
  })

  it('install that resolves without storing anything leaves installed false', async () => {
    const { manager, queries, installs } = fakeManager()
    const m = useModel(manager, spec('a'))
    queries[0].d.resolve(false)
    await flush()
    const p = m.install()
    installs[0].d.resolve() // no Cache Storage, or the quota was hit: nothing kept
    await flush()
    expect(queries).toHaveLength(2)
    queries[1].d.resolve(false)
    await p
    expect(m.installed.value).toBe(false)
    expect(m.installing.value).toBe(false)
    expect(m.error.value).toBeNull()
  })

  it('the query after an install is ignored once the model changed', async () => {
    const { manager, queries, installs } = fakeManager(true)
    const model = ref(spec('a'))
    const m = useModel(manager, model)
    const p = m.install()
    installs[0].d.resolve()
    await flush()
    expect(queries.map((q) => q.id)).toEqual(['a', 'a'])
    model.value = spec('b')
    await flush()
    queries[2].d.resolve(false)
    await flush()
    queries[1].d.resolve(true)
    await p
    expect(m.installed.value).toBe(false)
  })
})
