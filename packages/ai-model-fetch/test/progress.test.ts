import { describe, expect, it } from 'vitest'
import { createProgressTracker } from '../src/core/progress'
import type { ModelFile, ModelProgress } from '../src/types'

const a: ModelFile = { url: 'https://example.invalid/a.bin', bytes: 100 }
const b: ModelFile = { url: 'https://example.invalid/b.bin', bytes: 50 }
const c: ModelFile = { url: 'https://example.invalid/c.bin' }

function clock(start = 1000) {
  let t = start
  return { now: () => t, advance: (ms: number) => { t += ms } }
}

function setup(files: { file: ModelFile; cached: boolean }[]) {
  const events: (ModelProgress & { at: number })[] = []
  const time = clock()
  const tracker = createProgressTracker(files, (p) => events.push({ ...p, at: time.now() }), time.now)
  return { events, time, tracker }
}

describe('createProgressTracker', () => {
  it('emits the first onBytes at once, then at most one every 250 ms', () => {
    const { events, time, tracker } = setup([{ file: a, cached: false }])
    tracker.onBytes(a, 10)
    expect(events).toHaveLength(1)
    time.advance(100)
    tracker.onBytes(a, 20)
    time.advance(149)
    tracker.onBytes(a, 30)
    expect(events).toHaveLength(1)
    time.advance(1)
    tracker.onBytes(a, 40)
    expect(events).toHaveLength(2)
    expect(events[1]).toMatchObject({ loaded: 40, at: events[0].at + 250 })
    for (let i = 1; i < events.length; i++) expect(events[i].at - events[i - 1].at).toBeGreaterThanOrEqual(250)
  })

  it('always emits on fileDone and done, even inside the 250 ms window', () => {
    const { events, tracker } = setup([{ file: a, cached: false }, { file: b, cached: false }])
    tracker.onBytes(a, 10)
    tracker.fileDone(a, 100)
    tracker.onBytes(b, 10) // throttled
    tracker.fileDone(b, 50)
    tracker.done()
    expect(events.map((e) => e.loaded)).toEqual([10, 100, 150, 150])
    expect(events.at(-1)).toMatchObject({ loaded: 150, total: 150, received: 150, toReceive: 150, file: b })
  })

  it('leaves cached files out of received and toReceive', () => {
    const { events, time, tracker } = setup([{ file: a, cached: true }, { file: b, cached: false }])
    tracker.fileDone(a, 100)
    expect(events[0]).toMatchObject({ loaded: 100, total: 150, received: 0, toReceive: 50, file: a })
    time.advance(250)
    tracker.onBytes(b, 20)
    expect(events[1]).toMatchObject({ loaded: 120, received: 20, toReceive: 50, file: b })
    tracker.fileDone(b, 50)
    tracker.done()
    expect(events.at(-1)).toMatchObject({ loaded: 150, total: 150, received: 50, toReceive: 50 })
  })

  it('never reports total below loaded when a size is unknown or wrong', () => {
    const { events, time, tracker } = setup([{ file: a, cached: false }, { file: c, cached: false }])
    tracker.fileDone(a, 100)
    for (let n = 0; n <= 400; n += 40) {
      time.advance(300)
      tracker.onBytes(c, n)
    }
    tracker.fileDone(c, 400)
    tracker.done()
    for (const e of events) {
      expect(e.total).toBeGreaterThanOrEqual(e.loaded)
      expect(e.toReceive).toBeGreaterThanOrEqual(e.received)
    }
    expect(events.at(-1)).toMatchObject({ loaded: 500, total: 500, received: 500 })
  })

  it('reports total 0 when no file declares bytes, so a UI can show an indeterminate bar', () => {
    const d: ModelFile = { url: 'https://example.invalid/d.bin' }
    const { events, time, tracker } = setup([{ file: c, cached: false }, { file: d, cached: false }])
    tracker.onBytes(c, 40)
    time.advance(300)
    tracker.onBytes(c, 80)
    tracker.fileDone(c, 80)
    tracker.fileDone(d, 20)
    tracker.done()
    expect(events.map((e) => e.total)).toEqual([0, 0, 0, 0, 0])
    expect(events.at(-1)).toMatchObject({ loaded: 100, received: 100 })
  })

  it('done reports the last file', () => {
    const { events, tracker } = setup([{ file: a, cached: true }, { file: b, cached: true }])
    tracker.fileDone(a, 100)
    tracker.fileDone(b, 50)
    tracker.done()
    expect(events.at(-1)!.file).toBe(b)
  })
})
