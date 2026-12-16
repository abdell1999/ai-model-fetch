export class DownloadStalledError extends Error {
  readonly url: string
  readonly ms: number
  constructor(url: string, ms: number) {
    super(`Download of ${url} stalled: no data for ${ms} ms`)
    this.name = 'DownloadStalledError'
    this.url = url
    this.ms = ms
  }
}

export class HttpError extends Error {
  readonly url: string
  readonly status: number
  constructor(url: string, status: number) {
    super(`Request to ${url} failed with HTTP ${status}`)
    this.name = 'HttpError'
    this.url = url
    this.status = status
  }
}

export class SizeMismatchError extends Error {
  readonly url: string
  readonly expected: number
  readonly actual: number
  constructor(url: string, expected: number, actual: number) {
    super(`Size mismatch for ${url}: expected ${expected} bytes, got ${actual}`)
    this.name = 'SizeMismatchError'
    this.url = url
    this.expected = expected
    this.actual = actual
  }
}

export class IntegrityError extends Error {
  readonly url: string
  constructor(url: string) {
    super(`Integrity check failed for ${url}: sha256 does not match`)
    this.name = 'IntegrityError'
    this.url = url
  }
}

export class StorageFullError extends Error {
  readonly cause: unknown
  constructor(cause: unknown) {
    super('Not enough storage space to keep the model')
    this.name = 'StorageFullError'
    this.cause = cause
  }
}
