import { Errors, Method, PaymentRequest, Receipt, Store } from 'mppx'
import { keccak256, toBytes, type Hex } from 'viem'
import * as S from '../protocol/Session.js'
import * as P from '../protocol/Primitives.js'
import { InvalidRequestError, SessionError, SessionSimulationError, TransactionNotSubmittedError, TransactionOutcomeUnknownError,
  TransactionRevertedError, parseInput, paymentBoundary } from '../protocol/Errors.js'
import { checkIssuedChallenge, challengeTransport } from './Challenges.js'
import { meteredStream } from './SessionStream.js'
export { receiptEvent, needVoucherEvent } from './SessionStream.js'
import { mergeChannel, SessionRepository, type SessionOperation, type SessionState } from './SessionStore.js'
export type { SessionState } from './SessionStore.js'

type Billing = { cost: bigint; nonceKey: string; operationKey?: string | undefined }
export type SessionParameters = {
  adapter: S.Adapter
  currency: string
  /** Token deployments verified to transfer exact amounts and maintain non-rebasing balances. */
  verifiedCurrencies: readonly string[]
  recipient: string
  /** Authenticate a draft credential via the HTTP application's existing identity. */
  authenticateRequest?: (request: Method.CapturedRequest, challenge: S.Challenge) => Promise<string | null>
  minimumSponsoredDeposit?: string
  /** Configure the default forced-close watcher and optional idle closure. */
  maintenance?: { intervalMs?: number; idleTimeoutMs?: number; onError?: (error: unknown) => void }
  maxVouchersPerSecond?: number
  authorizationDomain?: P.AuthorizationDomain
  credentialTypes?: readonly ('hash' | 'permit2' | 'authorization')[]
  permit2Contract?: string
  store: Store.AtomicStore
  /** Maximum live challenges per each of 256 storage buckets. Default: 64. */
  maxIssuedChallengesPerBucket?: number
  /** Charge one unit before service delivery. Set false to meter with manager.consume instead. */
  chargeOnVerify?: boolean
  /** Maximum retained request IDs per channel. New IDs are rejected at the limit. Default: 10,000. */
  maxIdempotencyRecords?: number
  /** Records may be pruned only this long after finalization. Default: 24 hours. */
  requestRetentionMs?: number
}
function fail(code: string, status: number, detail: string): never { throw new SessionError(code, status, detail) }
function live(state: SessionState | null): asserts state is SessionState {
  if (!state) fail('channel-not-found', 410, 'Session accounting not initialized.')
  if (state.closed || state.closing) fail('channel-finalized', 410, 'Channel closing or closed.')
}
function definitiveFailure(error: unknown): boolean {
  return error instanceof TransactionRevertedError || error instanceof TransactionNotSubmittedError || error instanceof SessionSimulationError ||
    (error instanceof SessionError && error.code === 'transaction-reverted')
}

export class SessionManager {
  async limitVoucher(channelId: Hex) {
    const id = P.Bytes32Schema.parse(channelId)
    const limit = this.parameters.maxVouchersPerSecond ?? 10
    // Use the existing channel record to bound storage for untrusted channel IDs.
    const allowed = await this.records.update(id, state => {
      if (!state) return { op: 'noop', result: true }
      const second = Math.floor(Date.now() / 1000)
      const count = state.rate?.second === second ? state.rate.count + 1 : 1
      if (count > limit) return { op: 'noop', result: false }
      return { op: 'set', value: { ...state, rate: { second, count } }, result: true }
    })
    if (!allowed) fail('rate-limited', 429, 'Voucher rate limit exceeded.')
  }

  private readonly streams = new Map<Hex, AbortController>()
  private timer?: ReturnType<typeof setInterval>
  private sweep: Promise<void> | undefined
  private readonly activeKey: string
  private readonly records: SessionRepository
  constructor(readonly parameters: SessionParameters) {
    const currency = P.TokenAddressSchema.parse(parameters.currency)
    if (!parameters.verifiedCurrencies?.some(token => P.isSameAddress(token, currency))) throw new Error('Session currency requires an independently verified exact-transfer token deployment.')
    if (parameters.minimumSponsoredDeposit !== undefined) P.Uint128Schema.parse(parameters.minimumSponsoredDeposit)
    if (typeof parameters.store.update !== 'function') throw new TypeError('An atomic session store is required.')
    const max = parameters.maxIdempotencyRecords ?? 10_000
    const retention = parameters.requestRetentionMs ?? 86_400_000
    if (!Number.isSafeInteger(max) || max < 1) throw new RangeError('maxIdempotencyRecords must be a positive safe integer.')
    if (!Number.isSafeInteger(retention) || retention < 0) throw new RangeError('requestRetentionMs must be a nonnegative safe integer.')
    this.records = new SessionRepository(parameters.store,
      `tron:session:${parameters.adapter.chainId}:${P.normalizeAddress(parameters.adapter.escrowContract).toLowerCase()}`, max, retention)
    this.activeKey = `tron:session:active:${parameters.adapter.chainId}:${P.normalizeAddress(parameters.adapter.escrowContract)}:${P.normalizeAddress(parameters.recipient)}:${P.normalizeAddress(parameters.currency)}`
    const rate = parameters.maxVouchersPerSecond ?? 10
    if (!Number.isSafeInteger(rate) || rate < 1) throw new RangeError('Invalid voucher rate limit.')
    const { intervalMs = 60_000, idleTimeoutMs, onError = (error: unknown) => console.error('Session maintenance failed', error) } = parameters.maintenance ?? {}
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs >= 600_000 || typeof onError !== 'function') throw new RangeError('Invalid session maintenance interval or error handler.')
    if (idleTimeoutMs !== undefined && (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 1)) throw new RangeError('Invalid idle timeout.')
    const tick = () => { void this.maintain().catch(onError) }
    this.timer = setInterval(tick, intervalMs)
    this.timer.unref?.()
    tick()
  }
  private binding(request: S.Request) { return JSON.stringify([request.amount, request.currency, request.recipient, request.unitType ?? '', request.externalId ?? '', request.methodDetails.minVoucherDelta ?? '0']) }
  state(id: Hex): Promise<SessionState | null> {
    return paymentBoundary(() => this.records.read(parseInput(P.Bytes32Schema, id, 'channel ID')))
  }
  private source(value: string | undefined, chainId: number) {
    try { return P.parseSource(value, chainId) }
    catch (cause) { throw new InvalidRequestError('Missing or wrong-chain TRON source.', cause) }
  }
  private assertRequest(request: S.Request, id: Hex): void {
    const adapter = this.parameters.adapter
    if (request.methodDetails.chainId !== adapter.chainId || !P.isSameAddress(request.methodDetails.escrowContract, adapter.escrowContract) ||
        !P.isSameAddress(request.currency, this.parameters.currency) || !P.isSameAddress(request.recipient, this.parameters.recipient)) fail('challenge-not-found', 402, 'Session route mismatch.')
    if (request.methodDetails.channelId && request.methodDetails.channelId !== id) throw new InvalidRequestError('Resume channel mismatch.')
  }
  private async assertGrace(): Promise<void> {
    const grace = await this.parameters.adapter.gracePeriod()
    if (!Number.isSafeInteger(grace) || grace < 600) throw new Errors.InternalPaymentError({ cause: new Error('Escrow grace period must be at least 600 seconds.') })
  }
  private async channel(request: S.Request, id: Hex, allowPendingClose = false): Promise<S.Channel> {
    this.assertRequest(request, id)
    await this.assertGrace()
    const channel = await this.parameters.adapter.channel(id)
    if (!channel || P.isSameAddress(channel.payer, P.zeroAddress)) fail('channel-not-found', 410, 'Channel not found.')
    if (channel.finalized) fail('channel-finalized', 410, 'Channel finalized.')
    if (!allowPendingClose && channel.closeRequestedAt !== '0') fail('channel-finalized', 410, 'Channel has a pending forced close.')
    if (!P.isSameAddress(channel.payee, request.recipient) || !P.isSameAddress(channel.token, request.currency)) fail('channel-not-found', 410, 'Channel payee or token mismatch.')
    // Invalid node state is an infrastructure failure, not a bad client request.
    P.Uint128Schema.parse(channel.deposit)
    P.Uint128Schema.parse(channel.settled)
    if (BigInt(channel.settled) > BigInt(channel.deposit)) throw new Errors.InternalPaymentError()
    return channel
  }

  accept(requestInput: S.Request, payloadInput: S.Payload, source?: string): Promise<SessionState> {
    return paymentBoundary(async () => (await this.prepare(parseInput(S.RequestSchema, requestInput, 'session request'),
      parseInput(S.PayloadSchema, payloadInput, 'session payload'), source))())
  }
  /** HTTP callers must also verify challenge issuance and route binding. */
  acceptRequest(challenge: S.Challenge, payloadInput: S.Payload, source?: string, options: { requireServiceUnit?: boolean; billing?: Billing | undefined } = {}): Promise<SessionState> {
    return paymentBoundary(async () => (await this.prepare(parseInput(S.RequestSchema, challenge.request, 'session request'),
      parseInput(S.PayloadSchema, payloadInput, 'session payload'), source, challenge, options.requireServiceUnit, options.billing))())
  }
  private async verifyVoucher(request: S.Request, payload: S.Payload, channel: S.Channel, deposit = channel.deposit): Promise<void> {
    if (payload.action === 'topUp') return
    const signature = payload.action === 'open' && payload.type !== 'hash' ? payload.voucherSignature : payload.signature
    const signer = P.isSameAddress(channel.authorizedSigner, P.zeroAddress) ? channel.payer : channel.authorizedSigner
    const data = P.voucherTypedData({ ...request.methodDetails, channelId: payload.channelId, cumulativeAmount: payload.cumulativeAmount })
    let recovered: string | undefined
    try { recovered = await P.recoverSigner(data, signature) } catch { /* Contract signatures may be variable length. */ }
    const matches = recovered && P.isSameAddress(recovered, signer)
    if (!matches && !await this.parameters.adapter.contractSignature?.(signer, P.typedDataHash(data), signature)) {
      if (recovered) fail('signer-mismatch', 402, 'Voucher signer differs from the channel signer.')
      fail('invalid-signature', 402, 'Voucher signature invalid.')
    }
    if (BigInt(payload.cumulativeAmount) > BigInt(deposit)) fail('amount-exceeds-deposit', 402, 'Voucher exceeds deposit.')
  }
  async prepare(request: S.Request, payload: S.Payload, source?: string, challenge?: S.Challenge,
    requireServiceUnit = this.parameters.chargeOnVerify !== false, billing?: Billing, authenticated?: string): Promise<() => Promise<SessionState>> {
    if (challenge?.expires !== undefined && !(Date.parse(challenge.expires) > Date.now())) fail('challenge-not-found', 402, 'Session challenge expired.')
    const id = payload.channelId
    this.assertRequest(request, id)
    await this.assertGrace()
    let funding: S.Funding | undefined
    if ('type' in payload && payload.type !== 'hash') funding = parseInput(S.FundingSchema, payload, 'funding payload')
    if (payload.action === 'voucher') funding = payload.deposit
    if ('type' in payload && !(request.methodDetails.credentialTypes ?? ['hash']).includes(payload.type)) throw new InvalidRequestError('Credential format not advertised.')
    if (funding) {
      if (!(this.parameters.credentialTypes ?? ['hash']).includes(funding.type)) throw new InvalidRequestError('Funding capability not configured.')
      if (funding.type === 'permit2' && (!this.parameters.permit2Contract || !request.methodDetails.permit2Contract ||
          !P.isSameAddress(request.methodDetails.permit2Contract, this.parameters.permit2Contract))) throw new InvalidRequestError('Untrusted Permit2 contract.')
      if (!this.parameters.adapter.prepareFunding) throw new InvalidRequestError('Adapter has no sponsored funding support.')
      if (source && !P.isSameAddress(this.source(source, request.methodDetails.chainId), funding.authorization.from)) fail('signer-mismatch', 402, 'Funding source mismatch.')
    }
    const amount = funding ? ('value' in funding.authorization ? funding.authorization.value : funding.authorization.permitted.amount) : undefined
    if (payload.action === 'topUp' && funding && payload.additionalDeposit !== amount) throw new InvalidRequestError('TopUp amount mismatch.')
    // Check the intended channel, voucher and accounting before spending relayer fees.
    // A sponsored open supplies all participant/signer terms before the channel exists.
    const before: S.Channel = funding?.action === 'open'
      ? { payer: funding.authorization.from, payee: request.recipient, token: request.currency, authorizedSigner: funding.authorizedSigner ?? P.zeroAddress,
        deposit: amount!, settled: '0', closeRequestedAt: '0', finalized: false }
      : await this.channel(request, id, payload.action === 'close' || payload.action === 'topUp')
    const proposedDeposit = BigInt(before.deposit) + (funding?.action === 'topUp' ? BigInt(amount!) : 0n)
    if (proposedDeposit >= 1n << 128n) throw new InvalidRequestError('Deposit exceeds uint128.')
    if (source && funding?.action !== 'topUp' && !P.isSameAddress(this.source(source, request.methodDetails.chainId), before.payer)) fail('signer-mismatch', 402, 'Session source mismatch.')
    const previous = await this.state(id)
    if (previous) {
      live(previous)
      if (previous.binding !== this.binding(request)) throw new InvalidRequestError('Session terms changed.')
    }
    if (payload.action !== 'open' && !previous && funding?.action !== 'open') fail('channel-not-found', 410, 'Session accounting not initialized.')
    await this.verifyVoucher(request, payload, before, proposedDeposit.toString())
    if (payload.action === 'open' && proposedDeposit - BigInt(before.settled) < BigInt(request.amount)) fail('insufficient-balance', 402, 'Deposit does not cover one unit.')
    if (payload.action !== 'topUp') {
      const accepted = BigInt(previous?.acceptedCumulative ?? before.settled)
      const spent = BigInt(previous?.spent ?? before.settled)
      const cumulative = BigInt(payload.cumulativeAmount)
      if (payload.action === 'close' && cumulative < spent && accepted < spent) fail('insufficient-balance', 402, 'Close voucher does not cover delivered service.')
      if (payload.action !== 'close' && cumulative > accepted && cumulative - accepted < BigInt(request.methodDetails.minVoucherDelta ?? '0')) fail('delta-too-small', 402, 'Voucher increment below minimum.')
      if (funding && challenge && requireServiceUnit && payload.action === 'open' &&
          (cumulative > accepted ? cumulative : accepted) - spent < BigInt(request.amount)) fail('insufficient-balance', 402, 'Voucher does not cover one service unit.')
    }
    if (challenge) {
      const proof = payload.requestAuthorization
      const signer = payload.action === 'topUp' ? funding?.authorization.from ?? before.payer
        : P.isSameAddress(before.authorizedSigner, P.zeroAddress) ? before.payer : before.authorizedSigner
      if (!proof && (!authenticated || !P.isSameAddress(authenticated, signer))) fail('invalid-request-authorization', 402, 'Session request requires payer authentication.')
      if (proof && !await P.verifySigner(S.requestAuthorizationTypedData(challenge, payload, proof.nonce), proof.signature, signer,
        this.parameters.adapter.contractSignature)) fail('invalid-request-authorization', 402, 'Session request signature invalid.')
    }
    if (funding) {
      if (payload.action === 'voucher' && funding.action === 'open' && previous) throw new InvalidRequestError('Embedded deposit cannot open an existing channel.')
      const configuredFloor = BigInt(this.parameters.minimumSponsoredDeposit ?? '0')
      const floor = configuredFloor > BigInt(request.amount) ? configuredFloor : BigInt(request.amount) + 1n
      if (BigInt(amount!) < floor) fail('insufficient-balance', 402, 'Sponsored deposit below minimum.')
      await this.fund(request, id, funding, amount!, false, true)
    }
    if ('type' in payload && payload.type === 'hash') {
      this.source(source, request.methodDetails.chainId)
      if (!(this.parameters.credentialTypes ?? ['hash']).includes('hash')) throw new InvalidRequestError('Hash funding not configured.')
      await this.parameters.adapter.verifyTransaction(payload.hash, payload.action, id,
        payload.action === 'topUp' ? payload.additionalDeposit : undefined)
    }
    if (payload.action === 'open') {
      const expected = P.computeChannelId({ payer: before.payer, payee: before.payee, token: before.token, salt: payload.salt,
        authorizedSigner: payload.authorizedSigner, escrowContract: request.methodDetails.escrowContract, chainId: request.methodDetails.chainId })
      if (expected !== id || !P.isSameAddress(before.authorizedSigner, payload.authorizedSigner ?? P.zeroAddress)) throw new InvalidRequestError('Open channel identity mismatch.')
    }
    return async () => {
      if (billing?.operationKey) {
        if (!challenge?.expires) throw new InvalidRequestError('A keyed session operation requires an expiring challenge.')
        // A challenge can be fulfilled from several channels owned by this payer.
        // Reserve its business operation before funding or debiting any one of them.
        const digest = keccak256(toBytes(JSON.stringify([P.normalizeAddress(before.payer), challenge.realm, challenge.id, billing.operationKey])))
        const fundingId = funding ? keccak256(toBytes(JSON.stringify(funding))) : undefined
        const bucket = `tron:session:operations:${request.methodDetails.chainId}:${digest.slice(2, 5)}`
        await this.parameters.store.update(bucket, raw => {
          const now = Date.now(), expires = Date.parse(challenge.expires!)
          if (!(expires > now)) fail('challenge-not-found', 402, 'Session challenge expired.')
          const entries = Object.fromEntries(Object.entries((raw ?? {}) as Record<string, { channel: Hex; expires: number; fundingId?: string }>).filter(([, entry]) => entry.expires > now))
          const previous = entries[digest]
          if (previous) {
            if (previous.channel !== id || previous.fundingId !== fundingId) fail('request-replayed', 409, 'This operation is already bound to a channel and funding credential.')
            return { op: 'noop', result: undefined }
          }
          return { op: 'set', value: { ...entries, [digest]: { channel: id, expires, ...(fundingId ? { fundingId } : {}) } }, result: undefined }
        })
      }
      if (funding) await this.fund(request, id, funding, amount!)
      const channel = await this.channel(request, id, payload.action === 'close' || payload.action === 'topUp')
      if (source && funding?.action !== 'topUp' && !P.isSameAddress(this.source(source, request.methodDetails.chainId), channel.payer)) fail('signer-mismatch', 402, 'Session source mismatch.')
      if (payload.action === 'open') {
        const expected = P.computeChannelId({ payer: channel.payer, payee: channel.payee, token: channel.token,
          salt: payload.salt, authorizedSigner: payload.authorizedSigner, escrowContract: request.methodDetails.escrowContract, chainId: request.methodDetails.chainId })
        if (expected !== id || !P.isSameAddress(channel.authorizedSigner, payload.authorizedSigner ?? P.zeroAddress)) throw new InvalidRequestError('Open channel identity mismatch.')
        if (BigInt(channel.deposit) - BigInt(channel.settled) < BigInt(request.amount)) fail('insufficient-balance', 402, 'Deposit does not cover one unit.')
      }
      await this.registerChannel(id)
      if (payload.action === 'topUp') {
        return this.records.update(id, current => {
          live(current)
          if (current.binding !== this.binding(request)) throw new InvalidRequestError('Session terms changed.')
          if (payload.type === 'hash' && current.lastTopUp !== payload.hash &&
              BigInt(channel.deposit) !== BigInt(current.deposit) + BigInt(payload.additionalDeposit)) throw new InvalidRequestError('TopUp deposit increase mismatch.')
          if (payload.type !== 'hash' && channel.deposit !== previous!.deposit &&
              BigInt(channel.deposit) < BigInt(previous!.deposit) + BigInt(payload.additionalDeposit)) throw new InvalidRequestError('TopUp deposit increase mismatch.')
          const next = { ...mergeChannel(current, channel), lastActivity: Date.now(), ...(payload.type === 'hash' ? { lastTopUp: payload.hash } : {}) }
          return { op: 'set', value: next, result: next }
        })
      }
      const signature = payload.action === 'open' && payload.type !== 'hash' ? payload.voucherSignature : payload.signature
      const cumulativeAmount = payload.cumulativeAmount
      await this.verifyVoucher(request, payload, channel)
      const binding = this.binding(request)
      const applyVoucher = (current: SessionState | null): SessionState => {
        if (current) live(current)
        if (current && current.binding !== binding) throw new InvalidRequestError('Session terms changed.')
        const initial = { ...mergeChannel(current ?? { version: 2, binding, acceptedCumulative: channel.settled, spent: channel.settled,
          settledOnChain: channel.settled, deposit: channel.deposit, signature, closed: false, closing: false, requestCount: 0 }, channel), lastActivity: Date.now() }
        if (BigInt(cumulativeAmount) <= BigInt(initial.acceptedCumulative)) return initial
        if (payload.action !== 'close' && BigInt(cumulativeAmount) - BigInt(initial.acceptedCumulative) < BigInt(request.methodDetails.minVoucherDelta ?? '0')) fail('delta-too-small', 402, 'Voucher increment below minimum.')
        return { ...initial, acceptedCumulative: cumulativeAmount, signature }
      }
      if (billing) return this.records.consume(id, binding, billing.cost, channel.deposit, billing.nonceKey, true, billing.operationKey, applyVoucher)
      const state = await this.records.update(id, current => {
        const next = applyVoucher(current)
        return { op: 'set', value: next, result: next }
      })
      if (payload.action !== 'close') return state
      return this.close(id, cumulativeAmount, signature)
    }
  }

  private async fund(request: S.Request, id: Hex, funding: S.Funding, amount: string, recoverOnly = false, validateOnly = false): Promise<Hex> {
    const key = `${this.records.key(id)}:fund:${P.typedDataHash(S.fundingTypedData(request, id, funding, this.parameters.authorizationDomain))}`
    const binding = keccak256(toBytes(PaymentRequest.serialize(funding)))
    type FundingRecord = { id: string; status: 'pending' | 'submitted' | 'verified' | 'failed' | 'unknown'; hash?: Hex; binding?: Hex }
    const existing = await this.parameters.store.get(key) as FundingRecord | null
    if (recoverOnly && (!existing?.hash || existing.status === 'failed')) throw new TransactionOutcomeUnknownError()
    if (existing?.binding && existing.binding !== binding) throw new InvalidRequestError('Funding credential differs from the reserved authorization.')
    if (existing?.binding === binding && !existing.hash && existing.status !== 'failed') throw new TransactionOutcomeUnknownError()
    // Only the exact authorization validated before submission can recover its
    // saved hash after expiry. Legacy records still require full validation.
    if (!existing?.hash || existing.status === 'failed' || existing.binding !== binding) {
      await S.validateFunding(request, id, funding, this.parameters.authorizationDomain, this.parameters.adapter.contractSignature)
    }
    if (validateOnly) return binding
    const prepared = !recoverOnly && (!existing || existing.status === 'failed')
      ? await this.parameters.adapter.prepareFunding!(request, id, funding) : undefined
    const preparedHash = prepared && P.Bytes32Schema.parse(prepared.hash)
    const operationId = crypto.randomUUID()
    const record = await this.parameters.store.update(key, (raw): Store.Change<unknown, { submit: boolean; hash: Hex | undefined; id: string }> => {
      const current = raw as FundingRecord | null
      if (current?.binding && current.binding !== binding) throw new InvalidRequestError('Funding credential differs from the reserved authorization.')
      if (raw === null || current?.status === 'failed') {
        if (!preparedHash) throw new TransactionOutcomeUnknownError()
        return { op: 'set', value: { id: operationId, status: 'submitted', hash: preparedHash, binding }, result: { submit: true, hash: preparedHash, id: operationId } }
      }
      if (current?.hash) return { op: 'noop', result: { submit: false, hash: current.hash, id: current.id } }
      throw new TransactionOutcomeUnknownError()
    })
    const save = (status: FundingRecord['status'], hash?: Hex) => this.parameters.store.update(key, raw => {
      const current = raw as FundingRecord | null
      if (!current || current.id !== record.id || (current.binding && current.binding !== binding)) return { op: 'noop', result: undefined }
      // A concurrent successful confirmation must never be regressed by an
      // older timeout or failure, nor may an old attempt overwrite a retry.
      if (current.status === 'verified') return { op: 'noop', result: undefined }
      return { op: 'set', value: { ...current, binding, status, ...(hash ? { hash } : {}) }, result: undefined }
    })
    let hash = record.hash
    try {
      if (record.submit) {
        if (P.TransactionIdSchema.parse(await prepared!.broadcast()) !== hash) throw new TransactionOutcomeUnknownError(hash)
      }
      await this.parameters.adapter.verifyTransaction(hash!, funding.action, id, amount)
      await save('verified', hash)
      return hash!
    } catch (error) {
      if (definitiveFailure(error)) {
        await save('failed', hash)
        throw error instanceof TransactionRevertedError ? new SessionError('transaction-reverted', 409, error.message) : error
      }
      hash ??= error instanceof TransactionOutcomeUnknownError ? error.hash : undefined
      await save('unknown', hash)
      throw new TransactionOutcomeUnknownError(hash, error)
    }
  }

  /** Confirm only an existing funding submission; never signs, broadcasts, or delivers service. */
  reconcileFunding(requestInput: S.Request, channelId: Hex, fundingInput: S.Funding): Promise<Hex> {
    return paymentBoundary(async () => {
      const request = parseInput(S.RequestSchema, requestInput, 'session request')
      const id = parseInput(P.Bytes32Schema, channelId, 'channel ID')
      const funding = parseInput(S.FundingSchema, fundingInput, 'funding payload')
      this.assertRequest(request, id)
      if (!(this.parameters.credentialTypes ?? ['hash']).includes(funding.type)) throw new InvalidRequestError('Funding capability not configured.')
      if (funding.type === 'permit2' && (!this.parameters.permit2Contract || !request.methodDetails.permit2Contract ||
          !P.isSameAddress(request.methodDetails.permit2Contract, this.parameters.permit2Contract))) throw new InvalidRequestError('Untrusted Permit2 contract.')
      const a = funding.authorization
      return this.fund(request, id, funding, 'value' in a ? a.value : a.permitted.amount, true)
    })
  }

  consume(requestInput: S.Request, channelId: Hex, units = 1, idempotencyKey?: string, options: { rejectReplay?: boolean } = {}): Promise<SessionState> {
    return paymentBoundary(async () => {
      const request = parseInput(S.RequestSchema, requestInput, 'session request')
      const id = parseInput(P.Bytes32Schema, channelId, 'channel ID')
      if (!Number.isSafeInteger(units) || units < 0) throw new InvalidRequestError('Units must be a nonnegative safe integer.')
      const channel = await this.channel(request, id)
      const cost = BigInt(request.amount) * BigInt(units)
      if (cost >= 1n << 128n) throw new InvalidRequestError('Service cost exceeds uint128.')
      return this.records.consume(id, this.binding(request), cost, channel.deposit, idempotencyKey, options.rejectReplay)
    })
  }
  /** Call after HTTP authorization on a route configured with chargeOnVerify false. */
  async stream(challenge: S.Challenge, channelId: Hex, frames: (signal: AbortSignal) => AsyncIterable<string>): Promise<Response> {
    if (this.parameters.chargeOnVerify !== false) throw new InvalidRequestError('Metered streams require chargeOnVerify false.')
    const request = parseInput(S.RequestSchema, challenge.request, 'session request')
    const id = parseInput(P.Bytes32Schema, channelId, 'channel ID')
    await this.channel(request, id)
    const streamId = crypto.randomUUID()
    const binding = this.binding(request)
    const initial = await this.records.update(id, current => {
      live(current)
      if (current.binding !== binding) throw new InvalidRequestError('Session terms changed.')
      const next = { ...current, streamId, lastActivity: Date.now() }
      return { op: 'set', value: next, result: next }
    })
    this.streams.get(id)?.abort()
    const owner = new AbortController()
    this.streams.set(id, owner)
    return meteredStream({ challenge: { ...challenge, request }, channelId: id, initial, frames,
      state: () => this.state(id),
      consume: async () => {
        const channel = await this.channel(request, id)
        return this.records.consume(id, binding, BigInt(request.amount), channel.deposit, undefined, false, undefined, undefined, streamId)
      },
      onFinish: () => { if (this.streams.get(id) === owner) this.streams.delete(id) },
    }, owner)
  }
  cleanup(): void {
    clearInterval(this.timer)
    for (const stream of this.streams.values()) stream.abort()
  }

  private async registerChannel(id: Hex): Promise<void> {
    await this.parameters.store.update(this.activeKey, raw => {
      const ids = (raw ?? []) as Hex[]
      return ids.includes(id) ? { op: 'noop', result: undefined } : { op: 'set', value: [...ids, id], result: undefined }
    })
  }

  /** Register a known channel from a deployment that previously ran without maintenance. */
  async watchChannel(channelId: Hex): Promise<void> {
    const id = P.Bytes32Schema.parse(channelId)
    if (!await this.state(id)) throw new InvalidRequestError('Session accounting not initialized.')
    const channel = await this.parameters.adapter.channel(id)
    if (!channel || !P.isSameAddress(channel.payee, this.parameters.recipient) || !P.isSameAddress(channel.token, this.parameters.currency)) throw new InvalidRequestError('Channel does not match this deployment.')
    await this.registerChannel(id)
  }

  /** A scheduler may also await this pass explicitly. Operations are fenced by the per-channel store. */
  maintain(): Promise<void> {
    return this.sweep ??= this.maintainActive().finally(() => { this.sweep = undefined })
  }

  private async maintainActive(): Promise<void> {
    const ids = (await this.parameters.store.get(this.activeKey) ?? []) as Hex[]
    const failures: unknown[] = []
    for (const id of ids) {
      try {
        let state = await this.state(id)
        if (!state) continue
        if (state.operation) state = await this.reconcile(id)
        if (state.operation) continue
        if (state.closed) {
          await this.parameters.store.update(this.activeKey, raw => ({ op: 'set', value: (raw as Hex[]).filter(key => key !== id), result: undefined }))
          continue
        }
        const channel = await this.parameters.adapter.channel(id)
        if (!channel || !P.isSameAddress(channel.payee, this.parameters.recipient) || !P.isSameAddress(channel.token, this.parameters.currency)) continue
        if (channel.finalized) { await this.reconcile(id); continue }
        if (channel.closeRequestedAt !== '0') {
          if (BigInt(state.acceptedCumulative) > BigInt(channel.settled)) await this.settle(id)
          continue
        }
        const idleMs = this.parameters.maintenance?.idleTimeoutMs
        if (idleMs && state.lastActivity !== undefined && state.lastActivity <= Date.now() - idleMs) {
          const operation = await this.reserve(id, 'close', undefined, undefined, Date.now() - idleMs)
          await this.execute(id, operation)
        }
      } catch (error) { failures.push(error) }
    }
    if (failures.length) throw new AggregateError(failures, 'Session maintenance failed.')
  }
  private async reserve(id: Hex, kind: SessionOperation['kind'], amount?: string, signature?: Hex, idleCutoff?: number): Promise<SessionOperation> {
    const operationId = crypto.randomUUID()
    return this.records.update(id, current => {
      live(current)
      if (idleCutoff !== undefined && (current.lastActivity ?? Infinity) > idleCutoff) fail('channel-active', 409, 'Channel resumed before idle close.')
      if (current.operation) fail('operation-in-progress', 409, 'An on-chain operation requires reconciliation.')
      const useSaved = amount === undefined || (kind === 'close' && BigInt(amount) < BigInt(current.spent))
      const cumulativeAmount = useSaved ? current.acceptedCumulative : amount
      if (kind === 'close' && BigInt(cumulativeAmount) < BigInt(current.spent)) fail('insufficient-balance', 402, 'Close voucher does not cover delivered service.')
      if (kind === 'settle' && BigInt(cumulativeAmount) <= BigInt(current.settledOnChain)) fail('nothing-to-settle', 409, 'No voucher available to settle.')
      const operation: SessionOperation = { id: operationId, kind, status: 'pending', cumulativeAmount, signature: useSaved ? current.signature : signature ?? current.signature }
      return { op: 'set', value: { ...current, operation, closing: kind === 'close' }, result: operation }
    })
  }
  private async finish(id: Hex, operation: SessionOperation | undefined, channel: Pick<S.Channel, 'deposit' | 'settled' | 'finalized'>, hash?: Hex): Promise<SessionState> {
    return this.records.update(id, current => {
      if (!current) throw new Errors.InternalPaymentError()
      if (current.operation?.id !== operation?.id) return { op: 'noop', result: current }
      const { operation: _operation, ...rest } = mergeChannel(current, channel)
      const next: SessionState = { ...rest, closing: false, closed: current.closed || channel.finalized,
        ...(channel.finalized ? { closedAt: current.closedAt ?? Date.now() } : {}), ...(hash ? { txHash: hash } : {}) }
      return { op: 'set', value: next, result: next }
    })
  }
  private async operationFailed(id: Hex, operation: SessionOperation, error: unknown, hash?: Hex): Promise<never> {
    const failed = definitiveFailure(error)
    hash ??= error instanceof TransactionOutcomeUnknownError ? error.hash : undefined
    await this.records.update(id, current => {
      if (!current || current.operation?.id !== operation.id) return { op: 'noop', result: undefined }
      if (failed) {
        const { operation: _operation, ...rest } = current
        return { op: 'set', value: { ...rest, closing: false }, result: undefined }
      }
      return { op: 'set', value: { ...current, operation: { ...operation, status: 'unknown', ...(hash ? { hash } : {}) } }, result: undefined }
    })
    if (failed) throw error instanceof TransactionRevertedError ? new SessionError('transaction-reverted', 409, error.message) : error
    throw new TransactionOutcomeUnknownError(hash, error)
  }
  private async execute(id: Hex, operation: SessionOperation): Promise<{ state: SessionState; settlement: P.Settlement }> {
    let hash: Hex | undefined
    try {
      const settlement = await this.parameters.adapter[operation.kind](id, operation.cumulativeAmount, operation.signature)
      hash = P.Bytes32Schema.parse(settlement.hash)
      await this.records.update(id, current => current?.operation?.id === operation.id
        ? { op: 'set', value: { ...current, operation: { ...operation, hash } }, result: undefined }
        : { op: 'noop', result: undefined })
      const state = await this.state(id)
      if (!state) throw new Errors.InternalPaymentError()
      return { state: await this.finish(id, operation, { deposit: state.deposit, settled: operation.cumulativeAmount,
        finalized: operation.kind === 'close' }, hash), settlement }
    } catch (error) { return this.operationFailed(id, operation, error, hash) }
  }
  private async close(id: Hex, amount: string, signature: Hex): Promise<SessionState> {
    return (await this.execute(id, await this.reserve(id, 'close', amount, signature))).state
  }
  settle(channelId: Hex): Promise<P.Settlement> {
    return paymentBoundary(async () => {
      const id = parseInput(P.Bytes32Schema, channelId, 'channel ID')
      return (await this.execute(id, await this.reserve(id, 'settle'))).settlement
    })
  }
  /** Never resubmits. Only confirmed chain state or a mined revert resolves an uncertain operation. */
  reconcile(channelId: Hex): Promise<SessionState> {
    return paymentBoundary(async () => {
      const id = parseInput(P.Bytes32Schema, channelId, 'channel ID')
      const state = await this.state(id)
      if (!state) fail('channel-not-found', 410, 'Session not found.')
      const confirmedChannel = this.parameters.adapter.confirmedChannel
        ? await this.parameters.adapter.confirmedChannel(id) : null
      if (!state.operation) return confirmedChannel?.finalized ? this.finish(id, undefined, confirmedChannel) : state
      const operation = state.operation
      if (confirmedChannel && (confirmedChannel.finalized || (operation.kind === 'settle' && BigInt(confirmedChannel.settled) >= BigInt(operation.cumulativeAmount)))) return this.finish(id, operation, confirmedChannel, operation.hash)
      const status = operation.hash && this.parameters.adapter.transactionStatus
        ? await this.parameters.adapter.transactionStatus(operation.hash) : 'pending'
      if (status === 'success') {
        return this.finish(id, operation, { deposit: state.deposit, settled: operation.cumulativeAmount,
          finalized: operation.kind === 'close' }, operation.hash)
      }
      if (status === 'reverted') {
        await this.records.update(id, current => {
          if (!current || current.operation?.id !== operation.id) return { op: 'noop', result: undefined }
          const { operation: _operation, ...rest } = current
          return { op: 'set', value: { ...rest, closing: false }, result: undefined }
        })
      }
      return (await this.state(id))!
    })
  }
  pruneRequests(channelId: Hex, limit = 100): Promise<number> {
    return paymentBoundary(() => this.records.prune(parseInput(P.Bytes32Schema, channelId, 'channel ID'), limit))
  }
}

export function session(parameters: SessionParameters): Method.Server<typeof S.method, Pick<S.Request, 'currency' | 'recipient' | 'methodDetails'>> & { manager: SessionManager } {
  if (parameters.credentialTypes?.includes('permit2')) parameters = { ...parameters, permit2Contract: P.permit2Address(parameters.adapter.chainId, parameters.permit2Contract) }
  const formats = [...(parameters.credentialTypes ?? ['hash'])]
  if (formats.some(f => f !== 'hash') && !parameters.adapter.prepareFunding) throw new Error('Sponsored funding requires adapter.prepareFunding().')
  if (formats.includes('permit2') && !parameters.permit2Contract) throw new Error('Configure TRON Permit2 address.')
  if (formats.includes('authorization') && !parameters.authorizationDomain) throw new Error('Configure EIP-3009 token domain.')
  if (parameters.adapter.canSettle === false || (parameters.adapter.settlementAccount && !P.isSameAddress(parameters.adapter.settlementAccount, parameters.recipient))) throw new Error('Session settlement requires the configured payee or a payee-authorized relayer.')
  const manager = new SessionManager(parameters)
  type Context = Method.VerifyContext<typeof S.method>
  async function preflight({ credential, envelope }: Context, terminal = false) {
    if (envelope) await checkIssuedChallenge(parameters.store, credential.challenge)
    const request = parseInput(S.RequestSchema, credential.challenge.request, 'session request')
    const payload = parseInput(S.PayloadSchema, credential.payload, 'session payload')
    if (terminal && envelope && payload.action === 'voucher') await manager.limitVoucher(payload.channelId)
    const voucherOnly = payload.action === 'voucher' && envelope?.capturedRequest.method === 'HEAD'
    const charge = parameters.chargeOnVerify !== false && !voucherOnly
    const key = envelope?.capturedRequest.headers.get('Idempotency-Key')
    if (key != null && (!key.length || key.length > 1024)) throw new InvalidRequestError('Invalid Idempotency-Key.')
    const billable = !voucherOnly && (payload.action === 'open' || payload.action === 'voucher')
    const identity = !payload.requestAuthorization && envelope && parameters.authenticateRequest
      ? await parameters.authenticateRequest(envelope.capturedRequest, { ...credential.challenge, request }) : null
    const billing = billable ? {
      cost: charge ? BigInt(request.amount) : 0n, nonceKey: payload.requestAuthorization ? `http:${payload.requestAuthorization.nonce}` : JSON.stringify(['http-payer', identity, credential.challenge.id, key]),
      operationKey: key ? JSON.stringify(['http-operation', credential.challenge.id, key]) : undefined,
    } : undefined
    const execute = await manager.prepare(request, payload, credential.source, { ...credential.challenge, request }, charge, billing, identity ?? undefined)
    return async () => {
      const state = await execute()
      return Receipt.from({ method: 'tron', intent: 'session', status: 'success', reference: payload.channelId,
        timestamp: new Date().toISOString(), challengeId: credential.challenge.id, channelId: payload.channelId,
        acceptedCumulative: state.acceptedCumulative, spent: state.spent, chainId: request.methodDetails.chainId,
        ...(state.txHash ? { txHash: state.txHash } : {}) })
    }
  }
  const validated = new WeakMap<Context['credential'], () => Promise<Receipt.Receipt>>()
  let ready: Promise<void> | undefined
  const configured = Method.toServer<typeof S.method, Pick<S.Request, 'currency' | 'recipient' | 'methodDetails'>>(S.method, {
    transport: challengeTransport(parameters.store, parameters.maxIssuedChallengesPerBucket, parameters.adapter.canPayFees),
    defaults: { currency: P.TokenAddressSchema.parse(parameters.currency), recipient: P.normalizeAddress(parameters.recipient),
      methodDetails: { chainId: parameters.adapter.chainId, escrowContract: P.normalizeAddress(parameters.adapter.escrowContract),
        credentialTypes: formats, feePayer: formats.some(f => f !== 'hash'),
        ...(parameters.permit2Contract ? { permit2Contract: P.normalizeAddress(parameters.permit2Contract) } : {}) } },
    async request({ request }) {
      const terms = S.RequestSchema.parse(request)
      if (!P.isSameAddress(terms.currency, parameters.currency) || !P.isSameAddress(terms.recipient, parameters.recipient) ||
          terms.methodDetails.chainId !== parameters.adapter.chainId || !P.isSameAddress(terms.methodDetails.escrowContract, parameters.adapter.escrowContract) ||
          terms.methodDetails.credentialTypes?.some(type => !formats.includes(type))) throw new Error('Session route differs from the configured deployment or capabilities.')
      if (terms.methodDetails.credentialTypes?.includes('permit2') && (!terms.methodDetails.permit2Contract ||
          !P.isSameAddress(terms.methodDetails.permit2Contract, parameters.permit2Contract!))) throw new Error('Session route Permit2 configuration mismatch.')
      await (ready ??= Promise.resolve().then(() => parameters.adapter.checkConfiguration?.(P.TokenAddressSchema.parse(parameters.currency),
        formats.includes('permit2') ? P.permit2Address(parameters.adapter.chainId, parameters.permit2Contract) : undefined, formats.includes('authorization'))).catch(cause => {
        ready = undefined
        throw new Errors.InternalPaymentError({ cause })
      }))
      return request
    },
    stableBinding: request => ({ ...request }),
    async validate(context) {
      const settle = await paymentBoundary(() => preflight(context, context.operation === 'broadcast'))
      if (context.operation === 'broadcast') validated.set(context.credential, settle)
      return { challenge: context.credential.challenge, credential: context.credential, request: context.credential.challenge.request,
        method: 'tron', intent: 'session', details: {} }
    },
    async broadcast(context) {
      return paymentBoundary(async () => {
        const settle = validated.get(context.credential) ?? await preflight(context, true)
        validated.delete(context.credential)
        return settle()
      })
    },
    respond({ credential, receipt, envelope }) {
      if (credential.payload.action === 'voucher' && envelope?.capturedRequest.method === 'HEAD') return new Response(null)
      if (credential.payload.action === 'topUp' || credential.payload.action === 'close') return Response.json(receipt)
      return undefined
    },
  })
  return Object.assign(configured, { manager })
}
