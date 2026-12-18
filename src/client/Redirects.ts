// Applications can authenticate with arbitrary headers. Only forward ordinary
// representation metadata across origins, even on a later hop back home.
const publicHeaders = new Set(['accept', 'accept-language', 'content-type', 'content-language', 'accept-payment'])
const redirects = new Set([301, 302, 303, 307, 308])

function stripPrivateHeaders(headers: Headers) {
  for (const name of [...headers.keys()]) {
    if (!publicHeaders.has(name) || /^Payment\s/i.test(headers.get(name)!)) headers.delete(name)
  }
}

export function redirectSafeFetch(fetch: typeof globalThis.fetch): typeof globalThis.fetch {
  return async (input, init) => {
    const mode = init?.redirect ?? (input instanceof Request ? input.redirect : 'follow')
    // mppx explicitly disables redirects on the credential-bearing retry.
    if (mode !== 'follow') return fetch(input, init)
    let request = new Request(input, { ...init, redirect: 'manual' })
    const origin = new URL(request.url).origin
    for (let hops = 0; ; hops++) {
      const response = await fetch(request.clone())
      if (response.type === 'opaqueredirect') throw new Error('Cannot safely follow an opaque redirect.')
      // Custom fetch implementations may return a Response with an empty URL.
      // mppx cannot enforce its automatic payment origin check in that case.
      if (response.status === 402 && new URL(request.url).origin !== origin) {
        await response.body?.cancel()
        throw new Error('Refusing to send payment credential across origins.')
      }
      const location = response.headers.get('location')
      if (!redirects.has(response.status) || !location) return response
      await response.body?.cancel()
      if (hops >= 20) throw new Error('Too many payment request redirects.')
      const from = new URL(request.url)
      const to = new URL(location, from)
      if (!['http:', 'https:'].includes(to.protocol) || (from.protocol === 'https:' && to.protocol !== 'https:')) {
        throw new Error('Unsafe payment redirect protocol.')
      }
      const headers = new Headers(request.headers)
      if (from.origin !== to.origin) stripPrivateHeaders(headers)
      const switchToGet = ((response.status === 301 || response.status === 302) && request.method === 'POST') ||
        (response.status === 303 && !['GET', 'HEAD'].includes(request.method))
      if (switchToGet) {
        for (const name of ['content-encoding', 'content-language', 'content-length', 'content-location', 'content-type', 'transfer-encoding']) headers.delete(name)
      }
      request = new Request(to, {
        method: switchToGet ? 'GET' : request.method, headers, redirect: 'manual',
        ...(!switchToGet && request.body ? { body: await request.arrayBuffer() } : {}),
        credentials: request.credentials, signal: request.signal, mode: request.mode, cache: request.cache, keepalive: request.keepalive,
        integrity: request.integrity, referrer: request.referrer, referrerPolicy: request.referrerPolicy,
      })
    }
  }
}

// prepareRequest follows redirects internally. Scope the header policy to one
// discovery and its subsequent pay() call, including concurrent discoveries.
export function preparedFetch(fetch: typeof globalThis.fetch, input: RequestInfo | URL, init?: RequestInit) {
  const original = input instanceof Request ? input : undefined
  const origin = new URL(original?.url ?? String(input), globalThis.location?.href).origin
  const callerHeaders = new Headers(init?.headers ?? original?.headers)
  let crossed = false
  return async (target: RequestInfo | URL, options?: RequestInit) => {
    const request = target instanceof Request && !options ? target : new Request(target, options)
    crossed ||= new URL(request.url).origin !== origin
    if (crossed) {
      // Remove caller credentials from the discovery request and its replay.
      // Keep a fresh Payment credential created for the destination challenge.
      for (const name of callerHeaders.keys()) {
        const value = request.headers.get(name)
        if (value === null || (publicHeaders.has(name) && !/^Payment\s/i.test(value))) continue
        if ((name === 'authorization' || name === 'payment-authorization') && /^Payment /i.test(value) && value !== callerHeaders.get(name)) continue
        request.headers.delete(name)
      }
    }
    return fetch(request)
  }
}
