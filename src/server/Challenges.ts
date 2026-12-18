import { base64urlnopad } from '@scure/base'
import { Constants, Credential, Errors, z, type Challenge, type Store } from 'mppx'
import { Transport } from 'mppx/server'
import { keccak256, toBytes } from 'viem'
import { InvalidRequestError, SessionError } from '../protocol/Errors.js'
import { matchesBinding, serializeBinding } from '../protocol/Http.js'

const BucketSchema = z.object({
  version: z.literal(2),
  entries: z.record(z.string(), z.object({ serialized: z.string(), expires: z.number() })),
})
const defaultLimit = 64
function location(id: string) {
  const digest = keccak256(toBytes(id))
  return { key: `tron:issued:v2:${digest.slice(2, 4)}`, digest }
}
function activeEntries(value: unknown, now: number) {
  if (value === null) return {}
  const parsed = BucketSchema.safeParse(value)
  if (!parsed.success) throw new Errors.InternalPaymentError({ cause: parsed.error })
  return Object.fromEntries(Object.entries(parsed.data.entries).filter(([, entry]) => entry.expires > now))
}
async function remember(store: Store.AtomicStore, challenge: Challenge.Challenge, limit: number): Promise<boolean> {
  const { key, digest } = location(challenge.id)
  const expires = Date.parse(challenge.expires ?? '')
  const serialized = serializeBinding(challenge)
  return store.update(key, value => {
    const entries = activeEntries(value, Date.now())
    if (expires <= Date.now()) return { op: 'noop', result: false }
    if (!entries[digest] && Object.keys(entries).length >= limit) return { op: 'set', value: { version: 2, entries }, result: false }
    entries[digest] = { serialized, expires }
    return { op: 'set', value: { version: 2, entries }, result: true }
  })
}

const { authorization, paymentAuthorization } = Constants.Headers
const credentialHeaders = [authorization, paymentAuthorization]
class CredentialHeaderError extends InvalidRequestError {}

export function decodeCredential(value: string) {
  // mppx accepts padded and standard Base64. Enforce the wire grammar before
  // delegating challenge decoding and opaque compatibility to mppx.
  const token = value.length <= 64 * 1024 && /^Payment +([A-Za-z0-9_-]+)$/i.exec(value)?.[1]
  if (!token) throw new Errors.MalformedCredentialError()
  let credential
  try {
    base64urlnopad.decode(token)
    credential = Credential.deserialize(value)
  } catch {
    throw new Errors.MalformedCredentialError()
  }
  const { payload } = credential
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Errors.MalformedCredentialError()
  return credential
}

// Check the actual field against the echo here. Once mppx builds the route
// challenge, bindCredential checks the echo against the server's selection.
export function getCredential(request: Request) {
  let payment: { field: string; value: string } | undefined
  for (const field of credentialHeaders) {
    const value = request.headers.get(field)
    if (!value) continue
    // Match mppx's 64 KiB limit before splitting combined header values.
    if (value.length > 64 * 1024) throw new CredentialHeaderError('Credential header is too large.')
    for (const part of value.split(',')) {
      const scheme = part.trim()
      if (!/^Payment\s+/i.test(scheme)) continue
      if (payment) throw new CredentialHeaderError('Send only one Payment credential per request.')
      payment = { field, value: scheme }
    }
  }
  if (!payment) return null
  const credential = decodeCredential(payment.value)
  const expected = payment.field === paymentAuthorization ? paymentAuthorization : undefined
  return credential.challenge.header === expected ? credential : null
}

/** Persist the bound auth-params before exposing an HTTP challenge. */
export function challengeTransport(store: Store.AtomicStore, limit = defaultLimit, available?: () => Promise<boolean>, configured?: Promise<boolean>): Transport.Http {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('maxIssuedChallengesPerBucket must be a positive safe integer.')
  const http = Transport.http()
  return {
    ...http,
    credentialHeaders,
    getCredential,
    bindCredential({ challenge, credential }) {
      if (challenge.header !== credential.challenge.header) {
        throw new Errors.InvalidChallengeError({ id: credential.challenge.id, reason: 'Credential header differs from this route' })
      }
      return credential
    },
    respondReceipt(options) {
      if (options.response.status >= 400) return options.response
      return http.respondReceipt(options)
    },
    async respondChallenge(options) {
      if (options.error instanceof CredentialHeaderError) {
        return Response.json(options.error.toProblemDetails(), {
          status: 400, headers: { 'Content-Type': 'application/problem+json', 'Cache-Control': 'no-store' },
        })
      }
      if (configured && !await configured) return Response.json({ error: 'Charge configuration failed.' }, { status: 500 })
      if (!options.error && available && !await available()) return Response.json({ error: 'Payment resources unavailable.' }, { status: 503, headers: { 'Retry-After': '60' } })
      const expires = Date.parse(options.challenge.expires ?? '')
      if (!Number.isFinite(expires) || expires <= Date.now()) return Response.json({ error: 'A finite future challenge expiry is required.' }, { status: 500 })
      if (!await remember(store, options.challenge, limit)) return Response.json({ error: 'Challenge capacity reached; retry later.' }, { status: 503 })
      let error = options.error
      if (options.challenge.intent === 'charge') {
        if (error instanceof Errors.VerificationFailedError && error.status !== 402) error = new Errors.VerificationFailedError({ reason: error.message })
      } else if (error instanceof Errors.InvalidPayloadError || error instanceof Errors.MalformedCredentialError) error = new InvalidRequestError('Malformed payment credential.', error)
      if (error instanceof Errors.InvalidChallengeError && options.challenge.intent === 'session') error = new SessionError('challenge-not-found', 402, 'Challenge unknown or expired.')
      return http.respondChallenge({ ...options, error })
    },
  }
}
/** Verify the issued binding without changing the registry during validation. */
export async function checkIssuedChallenge(store: Store.AtomicStore, challenge: Challenge.Challenge): Promise<void> {
  const { key, digest } = location(challenge.id)
  const serialized = serializeBinding(challenge)
  const expiry = Date.parse(challenge.expires ?? '')
  if (expiry > Date.now()) {
    if (matchesBinding(activeEntries(await store.get(key), Date.now())[digest]?.serialized, serialized)) return
    if (matchesBinding(await store.get(`tron:issued:${challenge.id}`), serialized)) return
  }
  throw new Errors.InvalidChallengeError({ id: challenge.id, reason: 'Challenge unknown, expired, or auth-params differ' })
}
export async function assertIssuedChallenge(store: Store.AtomicStore, challenge: Challenge.Challenge, limit = defaultLimit): Promise<void> {
  const { key, digest } = location(challenge.id)
  const serialized = serializeBinding(challenge)
  const found = await store.update(key, value => {
    const entries = activeEntries(value, Date.now())
    return { op: Object.keys(entries).length ? 'set' : 'delete', value: { version: 2, entries }, result: matchesBinding(entries[digest]?.serialized, serialized) }
  })
  if (found) return
  // Preserve still-valid challenges issued before the bounded registry upgrade.
  const legacyKey = `tron:issued:${challenge.id}`
  const legacy = await store.get(legacyKey)
  if (matchesBinding(legacy, serialized)) {
    const expires = Date.parse(challenge.expires ?? '')
    if (Number.isFinite(expires) && expires > Date.now()) {
      if (await remember(store, challenge, limit)) await store.delete(legacyKey)
      return
    }
    await store.delete(legacyKey)
  }
  throw new Errors.InvalidChallengeError({ id: challenge.id, reason: 'Challenge unknown, expired, or auth-params differ' })
}
