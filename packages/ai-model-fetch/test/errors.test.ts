import { describe, expect, it } from 'vitest'
import { DownloadStalledError, HttpError, IntegrityError, SizeMismatchError, StorageFullError } from '../src/index'

describe('errors', () => {
  it('HttpError', () => {
    const e = new HttpError('u', 404)
    expect(e).toBeInstanceOf(Error)
    expect(e.name).toBe('HttpError')
    expect(e.status).toBe(404)
    expect(e.url).toBe('u')
    expect(e.message).toContain('404')
    expect(e.message).toContain('u')
  })

  it('DownloadStalledError', () => {
    const e = new DownloadStalledError('u', 30000)
    expect(e).toBeInstanceOf(Error)
    expect(e.name).toBe('DownloadStalledError')
    expect(e.url).toBe('u')
    expect(e.ms).toBe(30000)
    expect(e.message).toContain('u')
    expect(e.message).toContain('30000')
  })

  it('SizeMismatchError', () => {
    const e = new SizeMismatchError('u', 10, 7)
    expect(e).toBeInstanceOf(Error)
    expect(e.name).toBe('SizeMismatchError')
    expect(e.url).toBe('u')
    expect(e.expected).toBe(10)
    expect(e.actual).toBe(7)
    expect(e.message).toContain('10')
    expect(e.message).toContain('7')
  })

  it('IntegrityError', () => {
    const e = new IntegrityError('u')
    expect(e).toBeInstanceOf(Error)
    expect(e.name).toBe('IntegrityError')
    expect(e.url).toBe('u')
    expect(e.message).toContain('u')
  })

  it('StorageFullError', () => {
    const cause = new Error('quota')
    const e = new StorageFullError(cause)
    expect(e).toBeInstanceOf(Error)
    expect(e.name).toBe('StorageFullError')
    expect(e.cause).toBe(cause)
  })
})
