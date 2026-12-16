/**
 * `fetch` falso para los tests. Devuelve `Response` reales con un `ReadableStream`
 * que entrega `body` por trozos bajo demanda y respeta la `signal` de la petición:
 * al cancelarla, la respuesta pendiente rechaza y el stream falla con `AbortError`,
 * igual que un `fetch` de verdad.
 */
export interface FakeRoute {
  body: Uint8Array
  /** Código HTTP. Por defecto 200. */
  status?: number
  /** Cabecera `Content-Length`. Por defecto `body.length`; `null` la omite. */
  contentLength?: number | null
  /** Tamaño de cada trozo. Por defecto 64 KiB. */
  chunkSize?: number
  /** Tras entregar al menos estos bytes, el stream deja de dar datos (sin cerrar). */
  hangAfter?: number
  /** Tras entregar al menos estos bytes, el stream falla con un error de red. */
  failAfter?: number
  /** Respuesta con `body === null`; el contenido sigue disponible con `arrayBuffer()`. */
  noBody?: boolean
  /** Las cabeceras no llegan nunca (hasta que se cancele la petición). */
  hangHeaders?: boolean
}

export interface FakeCall {
  url: string
  init: RequestInit | undefined
  /** Bytes que el stream ha entregado hasta ahora. */
  bytesSent: number
  /** Veces que el consumidor ha pedido datos al stream. */
  pulls: number
  /** El stream se ha cancelado desde el lado del consumidor. */
  cancelled: boolean
}

export type FakeFetch = typeof fetch & { calls: FakeCall[] }

const DEFAULT_CHUNK = 64 * 1024

function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError')
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

export function fakeFetch(routes: Record<string, FakeRoute>): FakeFetch {
  const calls: FakeCall[] = []

  const impl = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input)
    const call: FakeCall = { url, init, bytesSent: 0, pulls: 0, cancelled: false }
    calls.push(call)
    const signal = init?.signal ?? undefined
    if (signal?.aborted) return Promise.reject(abortError())

    const route = routes[url]
    if (!route) return Promise.resolve(new Response(null, { status: 404 }))

    const status = route.status ?? 200
    const headers = new Headers()
    const contentLength = route.contentLength === undefined ? route.body.length : route.contentLength
    if (contentLength !== null) headers.set('content-length', String(contentLength))

    if (route.noBody) {
      const response = new Response(route.body.slice(), { status, headers })
      Object.defineProperty(response, 'body', { value: null })
      call.bytesSent = route.body.length
      return Promise.resolve(response)
    }

    const chunkSize = route.chunkSize ?? DEFAULT_CHUNK
    let offset = 0
    let hangRelease: (() => void) | undefined
    let ctrl!: ReadableStreamDefaultController<Uint8Array>
    let done = false

    const stream = new ReadableStream<Uint8Array>(
      {
        start(c) {
          ctrl = c
        },
        pull(c) {
          call.pulls++
          if (route.failAfter !== undefined && offset >= route.failAfter) {
            done = true
            c.error(new TypeError('Failed to fetch'))
            return
          }
          if (route.hangAfter !== undefined && offset >= route.hangAfter) {
            // No resuelve: el stream no vuelve a pedir datos hasta que se cancele.
            return new Promise<void>((resolve) => {
              hangRelease = resolve
            })
          }
          if (offset >= route.body.length) {
            done = true
            c.close()
            return
          }
          const end = Math.min(offset + chunkSize, route.body.length)
          c.enqueue(route.body.slice(offset, end))
          call.bytesSent += end - offset
          offset = end
        },
        cancel() {
          call.cancelled = true
          done = true
          hangRelease?.()
        },
      },
      { highWaterMark: 0 },
    )

    const onAbort = () => {
      if (done) return
      done = true
      try {
        ctrl.error(abortError())
      } catch {
        // El stream ya estaba cerrado o cancelado.
      }
      hangRelease?.()
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const response = new Response(stream, { status, headers })
    if (!route.hangHeaders) return Promise.resolve(response)
    return new Promise<Response>((_, reject) => {
      signal?.addEventListener('abort', () => reject(abortError()), { once: true })
    })
  }

  return Object.assign(impl as typeof fetch, { calls })
}
