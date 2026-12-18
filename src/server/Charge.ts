import { Errors, Method, PaymentRequest, Receipt, Store, z } from 'mppx'
import { keccak256, toBytes, type Address, type Hex } from 'viem'
import * as C from '../protocol/Charge.js'
import * as P from '../protocol/Primitives.js'
import { ContractCallRevertedError, paymentBoundary, TransactionNotSubmittedError, TransactionOutcomeUnknownError, TransactionRevertedError } from '../protocol/Errors.js'
import { ChargeReservations } from './ChargeReservations.js'
import { checkIssuedChallenge, challengeTransport } from './Challenges.js'

export type HashChargeContext = {
  challenge: C.Challenge
  hash: Hex
  capturedRequest?: Method.CapturedRequest | undefined
}

export type ChargeParameters = {
  adapter: C.Adapter
  chainId: number
  currency: string
  recipient: string
  credentialTypes?: readonly C.CredentialType[]
  /** Authenticate the caller and bind this hash to the application's order. Return the expected payer, or null to reject. */
  authorizeHash?: (context: HashChargeContext) => string | null | Promise<string | null>
  permit2?: { address?: string; spender: string }
  authorizationDomain?: P.AuthorizationDomain
  store: Store.AtomicStore
  maxRelayAttemptsPerMinute?: number
  /** Maximum live challenges per each of 256 storage buckets. Default: 64. */
  maxIssuedChallengesPerBucket?: number
}
type Defaults = Pick<C.Request, 'currency' | 'recipient' | 'methodDetails'>
const JournalSchema = z.object({
  version: z.literal(1), binding: P.Bytes32Schema,
  status: z.enum(['pending', 'submitted', 'settled', 'failed', 'releasing']),
  challenge: z.object({ id: z.string(), realm: z.string(), expires: z.optional(z.string()), request: C.RequestSchema }),
  attempt: z.optional(z.string()), proofs: z.optional(z.array(z.string())), clientBroadcast: z.optional(z.boolean()),
  payer: z.optional(P.AddressSchema), hash: z.optional(P.Bytes32Schema), receipt: z.optional(Receipt.Schema), failure: z.optional(z.string()),
})
type Journal = z.infer<typeof JournalSchema>
export type ChargeMethod = Method.Server<typeof C.method, Defaults> & {
  /** Await before opening the HTTP listener to verify the configured endpoint and currency. */
  readonly ready: Promise<void>
  /** Confirm a saved submission without broadcasting. Does not run a protected handler. */
  reconcile: (challengeId: string) => Promise<Receipt.Receipt>
}
function readJournal(value: unknown): Journal {
  const result = JournalSchema.safeParse(value)
  if (!result.success) throw new Errors.InternalPaymentError({ cause: result.error })
  const journal = result.data
  // Older charge journals stored the internal, prefixed transaction ID in the receipt.
  if (journal.receipt && journal.hash) journal.receipt.reference = journal.hash.slice(2)
  return journal
}
class RelayRateLimitError extends Errors.PaymentError {
  constructor() { super('Relayer attempt limit reached.') }
  readonly type = 'https://paymentauth.org/problems/rate-limited'
  readonly title = 'Too Many Requests'
  override readonly status = 429
}
const rejected = (reason: string) => new Errors.VerificationFailedError({ reason })

export function charge(parameters: ChargeParameters): ChargeMethod {
  const adapter = parameters.adapter
  if (adapter.chainId !== parameters.chainId) throw new Error('Adapter chainId mismatch.')
  if (!Object.values(P.chains).some(id => id === parameters.chainId)) throw new Error(`Unsupported TRON chainId: ${parameters.chainId}.`)
  const credentialTypes = [...(parameters.credentialTypes ?? (parameters.authorizeHash ? ['transaction', 'hash'] as const : ['transaction'] as const))]
  credentialTypes.sort((a, b) => Number(b === 'permit2') - Number(a === 'permit2'))
  if (!credentialTypes.length || credentialTypes.some(t => !C.CredentialTypeSchema.safeParse(t).success)) throw new Error('Invalid charge credential types.')
  if (credentialTypes.some(t => t !== 'hash') && !adapter.prepare) throw new Error('Server-broadcast charges require an adapter that prepares the signed transaction and its hash before broadcast.')
  const attemptLimit = parameters.maxRelayAttemptsPerMinute ?? 60
  if (!Number.isSafeInteger(attemptLimit) || attemptLimit < 1) throw new RangeError('Invalid relayer attempt limit.')
  const authorizeHash = parameters.authorizeHash
  if (credentialTypes.includes('hash') && typeof authorizeHash !== 'function') throw new Error('Configure authorizeHash to authenticate hash charges and bind them to an order.')
  if (credentialTypes.includes('permit2') && !parameters.permit2) throw new Error('Configure a TRON Permit2 contract and spender.')
  if (credentialTypes.includes('authorization') && !parameters.authorizationDomain) throw new Error('Configure the EIP-3009 token domain.')
  const serverPaid = credentialTypes.some(t => t === 'permit2' || t === 'authorization')
  const relayer = adapter.relayer ?? adapter.payer
  if (serverPaid && (adapter.canRelay === false || !relayer || !adapter.checkSigner)) throw new Error('Server-paid charges require a relayer and current account permission checks.')
  if (serverPaid) P.TokenAddressSchema.parse(relayer)
  if (credentialTypes.includes('permit2') && !P.isSameAddress(relayer!, parameters.permit2!.spender)) throw new Error('Permit2 spender must match the submitting account.')
  const store = parameters.store
  if (typeof store?.update !== 'function') throw new Error('An atomic replay store is required.')
  const admission = new ChargeReservations(store, adapter.chainId)
  const defaults = {
    currency: P.TokenAddressSchema.parse(parameters.currency), recipient: P.normalizeAddress(parameters.recipient),
    methodDetails: { chainId: parameters.chainId, credentialTypes,
      ...(parameters.permit2 ? { permit2Address: P.permit2Address(adapter.chainId, parameters.permit2.address), spender: P.normalizeAddress(parameters.permit2.spender) } : {}) },
  }
  const journalKey = (id: string) => `tron:charge:challenge:${adapter.chainId}:${id}`
  const transactionKey = (hash: Hex) => `tron:charge:transaction:${adapter.chainId}:${hash}`
  function assertTerms(request: C.Request) {
    if (request.methodDetails.chainId !== adapter.chainId || !P.isSameAddress(request.currency, parameters.currency) || !P.isSameAddress(request.recipient, parameters.recipient)) throw rejected('Configured charge terms mismatch.')
  }
  async function claimProofs(journal: Journal) {
    for (const proof of journal.proofs!) {
      // A suspended installer can outlive its lease. Reclaim its marker only
      // after the owner's journal is gone or has been replaced by another attempt.
      type Owner = { binding?: string; challengeId?: string; attempt?: string }
      let stale: string | undefined
      for (;;) {
        const owner = await store.update(proof, raw => {
          const current = raw as Owner | null
          if (current === null || (stale && current.attempt === stale)) {
            return { op: 'set', value: { binding: journal.binding, challengeId: journal.challenge.id, attempt: journal.attempt }, result: null }
          }
          return { op: 'noop', result: current }
        })
        if (!owner || (owner.binding === journal.binding && owner.attempt === journal.attempt)) break
        if (!owner.challengeId || !owner.attempt) throw rejected('Payment proof has already been consumed.')
        const saved = await store.get(journalKey(owner.challengeId))
        if (saved !== null && readJournal(saved).attempt === owner.attempt) throw rejected('Payment proof has already been consumed.')
        stale = owner.attempt
      }
    }
  }
  async function release(key: string, journal: Journal) {
    await store.update(key, raw => {
      const current = readJournal(raw)
      if (current.attempt !== journal.attempt || (current.status !== journal.status && current.status !== 'releasing')) throw new TransactionOutcomeUnknownError(journal.hash)
      return { op: 'set', value: { ...current, status: 'releasing' }, result: undefined }
    })
    for (const proof of journal.proofs!) await store.update(proof, raw =>
      (raw as { attempt?: string } | null)?.attempt === journal.attempt
        ? { op: 'delete', result: undefined } : { op: 'noop', result: undefined })
    await store.update(key, raw => raw !== null && readJournal(raw).attempt === journal.attempt
      ? { op: 'delete', result: undefined } : { op: 'noop', result: undefined })
  }
  async function markSubmitted(key: string, journal: Journal) {
    await store.update(key, raw => {
      const current = readJournal(raw)
      if (current.attempt !== journal.attempt || current.status !== 'pending') throw new TransactionOutcomeUnknownError(journal.hash)
      return { op: 'set', value: { ...current, status: 'submitted' }, result: undefined }
    })
  }
  async function recoverInstallation(key: string, journal: Journal) {
    if (!journal.hash || !journal.proofs || !journal.attempt) throw new TransactionOutcomeUnknownError(journal.hash)
    const unlock = await admission.acquire([key, ...journal.proofs])
    try {
      const current = readJournal(await store.get(key))
      if (current.attempt !== journal.attempt) throw new TransactionOutcomeUnknownError(journal.hash)
      if (current.status === 'submitted') return await finish(key, current)
      if (current.status === 'settled' && current.receipt) return current.receipt
      if (current.status === 'failed') throw rejected(current.failure ?? 'Charge verification failed.')
      if (current.status === 'releasing' || !current.clientBroadcast) {
        // Only the submitted phase can have reached the broadcaster. A pending
        // server-side installation can be rolled back without sending a payment.
        await release(key, current)
        throw new TransactionNotSubmittedError()
      }
      try { await claimProofs(current) }
      catch (error) {
        if (error instanceof Errors.VerificationFailedError) await release(key, current)
        throw error
      }
      await markSubmitted(key, current)
      return await finish(key, { ...current, status: 'submitted' })
    } finally { await unlock() }
  }
  async function finish(key: string, journal: Journal, verified?: P.Settlement): Promise<Receipt.Receipt> {
    if (!journal.hash) throw new TransactionOutcomeUnknownError()
    const hash = journal.hash
    let result: P.Settlement
    try { result = verified ?? await adapter.verify(hash, journal.challenge.request, journal.payer) }
    catch (error) {
      if (error instanceof TransactionRevertedError || error instanceof Errors.VerificationFailedError) {
        const failure = error instanceof TransactionRevertedError ? 'Charge transaction reverted.' : error.message
        await store.update(key, value => {
          const current = readJournal(value)
          return current.status === 'submitted' && current.binding === journal.binding
            ? { op: 'set', value: { ...current, status: 'failed', failure }, result: undefined }
            : { op: 'noop', result: undefined }
        })
        throw rejected(failure)
      }
      throw new TransactionOutcomeUnknownError(hash, error)
    }
    if (result.hash !== hash) throw new Errors.InternalPaymentError()
    // Keep an owner on the transaction claim so a crash between the two writes
    // can resume. Legacy transaction markers are still treated as consumed.
    const claimed = await store.update(transactionKey(hash), current => {
      if (current === null) return { op: 'set', value: { challengeId: journal.challenge.id, binding: journal.binding }, result: true }
      const owner = current as { challengeId?: unknown; binding?: unknown }
      return { op: 'noop', result: owner.challengeId === journal.challenge.id && owner.binding === journal.binding }
    })
    if (!claimed) throw rejected('Transaction has already been consumed.')
    const receipt = Receipt.from({ method: 'tron', status: 'success', reference: hash.slice(2),
      timestamp: result.timestamp ?? new Date().toISOString(), challengeId: journal.challenge.id,
      chainId: adapter.chainId, ...(journal.challenge.request.externalId !== undefined ? { externalId: journal.challenge.request.externalId } : {}) })
    const settled = await store.update(key, value => {
      const current = readJournal(value)
      return current.status === 'submitted' && current.binding === journal.binding && current.hash === hash
        ? { op: 'set', value: { ...current, status: 'settled', receipt }, result: true }
        : { op: 'noop', result: false }
    })
    if (!settled) throw rejected('Challenge already used or settlement completed concurrently.')
    return receipt
  }
  const ready = Promise.resolve().then(() => adapter.checkConfiguration?.(defaults.currency, credentialTypes.includes('authorization')))
  // The HTTP transport also needs the outcome when a caller starts serving before ready resolves.
  const configured = ready.then(() => true, () => false)
  type Context = Method.VerifyContext<typeof C.method>
  type Settle = () => Promise<Receipt.Receipt>
  async function preflight({ credential, envelope }: Context, terminal = false): Promise<Settle> {
    try {
      if (envelope) await paymentBoundary(() => checkIssuedChallenge(store, credential.challenge))
      const request = C.RequestSchema.parse(credential.challenge.request)
      const parsedPayload = C.PayloadSchema.safeParse(credential.payload)
      if (!parsedPayload.success) throw new Errors.InvalidPayloadError({ reason: 'Malformed payment payload' })
      const payload = parsedPayload.data
      const challenge = { ...credential.challenge, request }
      const key = journalKey(challenge.id)
      assertTerms(request)
      C.assertType(request, payload.type)
      if (!credentialTypes.includes(payload.type)) throw new Errors.InvalidPayloadError({ reason: 'Unconfigured credential type' })
      if (payload.type === 'permit2' && (!parameters.permit2 || !request.methodDetails.permit2Address || !request.methodDetails.spender ||
          !P.isSameAddress(request.methodDetails.permit2Address, P.permit2Address(adapter.chainId, parameters.permit2.address)) || !P.isSameAddress(request.methodDetails.spender, parameters.permit2.spender))) throw new Error('Untrusted Permit2 contract or spender.')
      await paymentBoundary(() => ready)
      const saved = await paymentBoundary(() => store.get(key))
      const previous = saved === null ? undefined : readJournal(saved)
      // Hash credentials need an independently authenticated payer from the application.
      let payer: Address | undefined
      if (payload.type === 'permit2' && !credential.source) throw rejected('Permit2 requires a payer source.')
      if (payload.type === 'hash') {
        C.assertChallengeActive(challenge)
        const authorizedPayer = await paymentBoundary(async () => authorizeHash!({ challenge: structuredClone(challenge), hash: payload.hash, capturedRequest: envelope?.capturedRequest }))
        if (!authorizedPayer) throw rejected('Transaction is not authorized for this order.')
        payer = await paymentBoundary(async () => P.AddressSchema.parse(authorizedPayer))
        if (credential.source !== undefined && P.parseSource(credential.source, adapter.chainId) !== payer) throw rejected('Hash charge payer mismatch.')
      } else if (credential.source !== undefined) payer = P.parseSource(credential.source, adapter.chainId)
      else if (previous?.payer) payer = previous.payer
      else if (payload.type === 'authorization') payer = payload.from
      else if (payload.type === 'transaction') {
        if (!adapter.transactionPayer) throw new Error('Adapter must recover the transaction owner when source is omitted.')
        payer = await paymentBoundary(() => adapter.transactionPayer!(payload.signature))
      }
      const binding = keccak256(toBytes(PaymentRequest.serialize({
        id: challenge.id, realm: challenge.realm, expires: challenge.expires ?? '', request, payload, payer: payer ?? '',
      })))
      if (previous) {
        if (previous.binding !== binding) throw rejected('Payment credential does not match the reserved charge.')
        if (previous.status === 'settled') throw rejected('Challenge already used.')
        if (previous.status === 'failed') throw rejected(previous.failure ?? 'Charge verification failed.')
        if (previous.status === 'pending' || previous.status === 'releasing') throw new TransactionOutcomeUnknownError(previous.hash)
        // Terms/signature were validated before this exact credential was
        // reserved. Do not recheck consumed nonces, balance, or simulate it.
        return () => paymentBoundary(() => finish(key, previous))
      }
      if (payload.type === 'hash' && await paymentBoundary(() => store.get(transactionKey(payload.hash))) !== null) throw rejected('Transaction has already been consumed.')
      await C.validatePayload({ challenge, payload, payer, authorizationDomain: parameters.authorizationDomain, contractSignature: adapter.contractSignature })
      if (payload.type === 'permit2' || payload.type === 'authorization') {
        await paymentBoundary(() => adapter.checkSigner!(payer!))
        if (terminal) {
          const minute = Math.floor(Date.now() / 60_000)
          const allowed = await paymentBoundary(() => store.update(`tron:charge:attempts:${adapter.chainId}:${payer}`, raw => {
            const previous = raw as { minute: number; count: number } | null
            const count = previous?.minute === minute ? previous.count + 1 : 1
            return count <= attemptLimit ? { op: 'set', value: { minute, count }, result: true } : { op: 'noop', result: false }
          }))
          if (!allowed) throw new RelayRateLimitError()
        }
        const state = await paymentBoundary(() => adapter.tokenState(request.currency, payer!, request.methodDetails.permit2Address))
        if (state.balance < BigInt(request.amount)) throw new Error('Insufficient token balance.')
        if (payload.type === 'permit2' && (state.allowance < BigInt(request.amount) ||
            await paymentBoundary(() => adapter.nonceUsed(request.methodDetails.permit2Address!, payer!, BigInt(payload.permit.nonce))))) throw new Error('Insufficient approval or used nonce.')
      }
      if (payload.type !== 'hash') await paymentBoundary(async () => {
        try { await adapter.simulate(challenge, payload, payer!) }
        catch (error) {
          if (error instanceof ContractCallRevertedError) throw rejected('Token transfer simulation reverted.')
          throw error
        }
      })
      // A rejected hash must not consume its challenge; this path cannot broadcast.
      const verifiedHash = payload.type === 'hash' ? await paymentBoundary(() => adapter.verify(payload.hash, request, payer)) : undefined
      C.assertChallengeActive(challenge)
      return async () => paymentBoundary(async () => {
        C.assertChallengeActive(challenge)
        const prepared = payload.type === 'hash' ? undefined : await adapter.prepare!(challenge, payload, payer!)
        const knownHash = P.TransactionIdSchema.parse(payload.type === 'hash' ? payload.hash : prepared!.hash)
        const proofKeys = [transactionKey(knownHash)]
        if (payload.type === 'authorization' || payload.type === 'permit2') {
          const contract = payload.type === 'permit2' ? request.methodDetails.permit2Address : request.currency
          const nonce = payload.type === 'permit2' ? payload.permit.nonce : payload.nonce
          proofKeys.push(`tron:charge:${adapter.chainId}:${payload.type}:${contract}:${payer}:${nonce}`)
        }
        const journal: Journal = { version: 1, status: 'pending', binding, hash: knownHash,
          attempt: crypto.randomUUID(), proofs: proofKeys, clientBroadcast: payload.type === 'hash',
          challenge: { id: challenge.id, realm: challenge.realm, request, ...(challenge.expires ? { expires: challenge.expires } : {}) },
          ...(payer ? { payer } : {}) }
        const unlock = await admission.acquire([key, ...proofKeys], challenge.expires)
        try {
          const reserved = await paymentBoundary(() => store.update(key, current => current === null
            ? { op: 'set', value: journal, result: true }
            : { op: 'noop', result: false }))
          if (!reserved) throw new TransactionOutcomeUnknownError()
          try { await claimProofs(journal) }
          catch (error) {
            if (error instanceof Errors.VerificationFailedError) {
              await release(key, journal)
              throw error
            }
            throw new TransactionOutcomeUnknownError(knownHash, error)
          }
          if (challenge.expires && Date.parse(challenge.expires) <= Date.now()) {
            await release(key, journal)
            throw new Errors.PaymentExpiredError({ expires: challenge.expires })
          }
          try { await markSubmitted(key, journal) }
          catch (cause) { throw new TransactionOutcomeUnknownError(knownHash, cause) }
          // Preserve known hashes on ambiguous submission errors, and only release
          // a reservation when the transport proves no transaction was submitted.
          let hash: Hex
          try { hash = payload.type === 'hash' ? payload.hash : P.TransactionIdSchema.parse(await prepared!.broadcast()) }
          catch (error) {
            if (error instanceof TransactionNotSubmittedError) {
              await release(key, { ...journal, status: 'submitted' })
              throw rejected('Transaction was not submitted.')
            }
            throw new TransactionOutcomeUnknownError(knownHash, error)
          }
          if (knownHash !== hash) throw new TransactionOutcomeUnknownError(knownHash)
          return await finish(key, { ...journal, status: 'submitted', hash }, verifiedHash)
        } finally { await unlock() }
      })
    } catch (error) {
      if (error instanceof TransactionRevertedError) throw rejected('Charge transaction reverted.')
      if (error instanceof Errors.PaymentError) throw error
      throw rejected(error instanceof Error ? error.message : 'Invalid TRON credential.')
    }
  }
  const validated = new WeakMap<Context['credential'], Settle>()
  const method = Method.toServer<typeof C.method, Defaults>(C.method, {
    defaults,
    async request({ request }) {
      const terms = C.RequestSchema.parse(request)
      assertTerms(terms)
      if (terms.methodDetails.credentialTypes.some(t => !credentialTypes.includes(t))) throw new Error('Unconfigured charge credential type.')
      if (terms.methodDetails.credentialTypes.includes('permit2') && (!P.isSameAddress(terms.methodDetails.spender!, defaults.methodDetails.spender!) ||
          !P.isSameAddress(terms.methodDetails.permit2Address!, defaults.methodDetails.permit2Address!))) throw new Error('Charge route Permit2 configuration mismatch.')
      await paymentBoundary(() => ready)
      return request
    },
    transport: challengeTransport(store, parameters.maxIssuedChallengesPerBucket, serverPaid ? adapter.canPayFees : undefined, configured),
    stableBinding: request => ({ amount: request.amount, currency: request.currency, recipient: request.recipient,
      externalId: request.externalId ?? '', methodDetails: request.methodDetails }),
    async validate(context) {
      const settle = await preflight(context, context.operation === 'broadcast')
      if (context.operation === 'broadcast') validated.set(context.credential, settle)
      return { challenge: context.credential.challenge, credential: context.credential, request: context.credential.challenge.request,
        method: 'tron', intent: 'charge', details: {} }
    },
    async broadcast(context) {
      const settle = validated.get(context.credential) ?? await preflight(context, true)
      validated.delete(context.credential)
      return settle()
    },
  })
  return Object.assign(method, {
    ready,
    async reconcile(challengeId: string): Promise<Receipt.Receipt> {
      try {
        await ready
        const key = journalKey(challengeId)
        const value = await store.get(key)
        if (value === null) throw new Errors.InvalidChallengeError({ id: challengeId, reason: 'No saved charge' })
        const journal = readJournal(value)
        if (journal.challenge.id !== challengeId) throw new Errors.InternalPaymentError()
        assertTerms(journal.challenge.request)
        if (journal.status === 'settled' && journal.receipt) return journal.receipt
        if (journal.status === 'failed') throw rejected(journal.failure ?? 'Charge verification failed.')
        if (journal.status !== 'submitted') return await recoverInstallation(key, journal)
        return await finish(key, journal)
      } catch (error) {
        if (error instanceof Errors.PaymentError) throw error
        throw new Errors.InternalPaymentError({ cause: error })
      }
    },
  })
}
