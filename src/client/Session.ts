import { planSessionPayment } from './SessionPlan.js'
import { Credential, Method, PaymentRequest, Receipt, Store, z } from 'mppx'
import { keccak256, toBytes, type Hex } from 'viem'
import { TransactionNotSubmittedError, TransactionOutcomeUnknownError, TransactionRevertedError } from '../protocol/Errors.js'
import { credentialHeader } from '../protocol/Http.js'
import * as S from '../protocol/Session.js'
import * as P from '../protocol/Primitives.js'

export type SessionParameters = {
  chainIds: readonly number[]
  currencies: readonly string[]
  escrowContracts: readonly string[]
  /** Trusted session payees. */
  recipients: readonly string[]
  maxUnitAmount: string
  maxDeposit?: string
  maxCumulativeAmount: string
  payer: string
  wallet: S.Wallet
  receiptStore?: Store.AtomicStore
  permit2Contract?: string
  /** Return unsigned instructions only. The SDK checks limits before wallet execution. */
  preparePayment?: (challenge: { id: string; realm: string; request: S.Request; acceptedCumulative: string; channel?: S.Channel | undefined }) => Promise<S.PaymentPlan>
}
export function session(parameters: SessionParameters) {
  if (!parameters.wallet) throw new TypeError('Session client requires a wallet.')
  const receipts = parameters.receiptStore ?? Store.memory()
  const walletAdapter = parameters.wallet.adapter
  const key = (id: Hex) => `tron:client:session:${walletAdapter.chainId}:${P.normalizeAddress(walletAdapter.escrowContract)}:${P.normalizeAddress(parameters.payer)}:${id}`
  const recordReceipt = async (response: Response, challenge: S.Challenge) => {
    if (!response.ok) throw new Error('Session payment was not accepted.')
    const receipt = z.object({ method: z.literal('tron'), intent: z.literal('session'), status: z.literal('success'),
      channelId: P.Bytes32Schema, reference: P.Bytes32Schema, challengeId: z.string(), chainId: P.ChainIdSchema,
      acceptedCumulative: P.Uint128Schema }).parse(Receipt.fromResponse(response))
    if (receipt.challengeId !== challenge.id || receipt.chainId !== walletAdapter.chainId || receipt.reference !== receipt.channelId ||
        (challenge.request.methodDetails.channelId && challenge.request.methodDetails.channelId !== receipt.channelId)) throw new Error('Session receipt mismatch.')
    await receipts.update(key(receipt.channelId), raw => {
      const previous = BigInt(P.Uint128Schema.parse(raw ?? '0'))
      return BigInt(receipt.acceptedCumulative) > previous ? { op: 'set', value: receipt.acceptedCumulative, result: undefined } : { op: 'noop', result: undefined }
    })
    return receipt
  }
  const currencies = parameters.currencies.map(currency => P.TokenAddressSchema.parse(currency))
  const recipients = parameters.recipients.map(P.normalizeAddress)
  if (!recipients.length) throw new Error('Configure at least one trusted session recipient.')
  P.Uint128Schema.parse(parameters.maxCumulativeAmount)
  type Challenge = S.Challenge & { method: 'tron'; intent: 'session'; header?: string | undefined }
  async function createCredential(challenge: Challenge, voucherOnly = false): Promise<string> {
    credentialHeader(challenge.header)
    const request = S.RequestSchema.parse(challenge.request)
    if (!recipients.some(recipient => P.isSameAddress(recipient, request.recipient))) throw new Error('Session recipient is not allowed.')
    if (!parameters.chainIds.includes(request.methodDetails.chainId) ||
        !currencies.some(c => P.isSameAddress(c, request.currency)) ||
        !parameters.escrowContracts.some(c => P.isSameAddress(c, request.methodDetails.escrowContract))) throw new Error('Session chain, token or escrow is not allowed.')
    if (BigInt(request.amount) > BigInt(P.Uint128Schema.parse(parameters.maxUnitAmount))) throw new Error('Session unit price exceeds policy.')
    const policy: S.ClientPolicy = { maxDeposit: parameters.maxDeposit ?? parameters.maxCumulativeAmount, maxCumulativeAmount: parameters.maxCumulativeAmount, expires: challenge.expires }
    S.assertClientPolicy(undefined, policy)
    const { wallet } = parameters
    if (wallet.payer && !P.isSameAddress(wallet.payer, parameters.payer)) throw new Error('Session wallet payer mismatch.')
    if (wallet.adapter.chainId !== request.methodDetails.chainId || !P.isSameAddress(wallet.adapter.escrowContract, request.methodDetails.escrowContract)) throw new Error('Session wallet network or escrow mismatch.')
    const readChannel = async (id: Hex, allowPendingClose: boolean, requirePayer = true) => {
      const channel = await wallet.adapter.channel(id)
      if (!channel || channel.finalized || (!allowPendingClose && channel.closeRequestedAt !== '0')) throw new Error('Session channel unavailable.')
      if ((requirePayer && !P.isSameAddress(channel.payer, parameters.payer)) || !P.isSameAddress(channel.payee, request.recipient) || !P.isSameAddress(channel.token, request.currency)) throw new Error('Session channel participants or token mismatch.')
      P.Uint128Schema.parse(channel.deposit)
      P.Uint128Schema.parse(channel.settled)
      if (BigInt(channel.settled) > BigInt(channel.deposit)) throw new Error('Invalid channel balance.')
      return channel
    }
    const automaticKey = !parameters.preparePayment ? `${key(P.challengeHash(challenge))}:fund:${keccak256(toBytes(PaymentRequest.serialize(request)))}` : undefined
    const prior = automaticKey ? await receipts.get(automaticKey) : null
    type FundingAttempt = { attempt?: string; plan?: S.PaymentPlan; totalDeposit?: string; credential?: string }
    const saved = prior as FundingAttempt | string | null
    const cached = typeof saved === 'string' ? saved : saved?.credential
    let savedPlan = typeof saved === 'object' && saved?.plan ? S.PaymentPlanSchema.parse(saved.plan) : undefined
    if (cached && !savedPlan) {
      // Existing stores saved only the wire credential. A hash open records
      // its amount on chain, while other funding payloads include the amount.
      const payload = S.PayloadSchema.parse(Credential.deserialize(cached).payload)
      savedPlan = S.PaymentPlanSchema.parse(payload.action === 'open' && payload.type === 'hash'
        ? { ...payload, deposit: (await readChannel(payload.channelId, true)).deposit } : payload)
    }
    const resume = request.methodDetails.channelId
    const channel = resume ? await readChannel(resume, true, false) : undefined
    const acceptedCumulative = resume ? P.Uint128Schema.parse(await receipts.get(key(resume)) ?? '0') : '0'
    const plan = savedPlan ?? S.PaymentPlanSchema.parse(parameters.preparePayment
      ? await parameters.preparePayment({ ...challenge, request: structuredClone(request), acceptedCumulative, channel: channel ? { ...channel } : undefined })
      : planSessionPayment({ ...challenge, request }, parameters.payer, channel, acceptedCumulative, policy.maxDeposit!))
    if (voucherOnly && plan.action !== 'voucher') throw new Error('Expected a voucher control update.')
    const fundingType = 'type' in plan ? plan.type : plan.action === 'voucher' ? plan.deposit?.type : undefined
    if (fundingType === 'permit2' && (!request.methodDetails.permit2Contract ||
        !P.isSameAddress(P.permit2Address(walletAdapter.chainId, parameters.permit2Contract), request.methodDetails.permit2Contract))) throw new Error('Untrusted session Permit2 deployment.')
    S.assertClientPolicy(plan, policy)
    if ('type' in plan && !(request.methodDetails.credentialTypes ?? ['hash']).includes(plan.type)) throw new Error('Session credential type not advertised.')
    if (resume && (!('channelId' in plan) || plan.channelId !== resume || plan.action === 'open' || (plan.action === 'voucher' && plan.deposit?.action === 'open'))) throw new Error('Resume channel mismatch.')
    if (plan.action === 'open') S.assertOpeningPlan(request, plan)
    let totalDeposit = typeof saved === 'object' ? saved?.totalDeposit : undefined
    if (totalDeposit && BigInt(totalDeposit) > BigInt(policy.maxDeposit!)) throw new Error('Deposit exceeds client deposit limit.')
    if (!savedPlan && 'channelId' in plan && plan.action !== 'open' && !(plan.action === 'voucher' && plan.deposit?.action === 'open')) {
      const current = await readChannel(plan.channelId, plan.action === 'topUp' || plan.action === 'close', plan.action !== 'topUp' || plan.type === 'hash')
      const funding = plan.action === 'voucher' ? plan.deposit : undefined
      const additional = plan.action === 'topUp' ? BigInt(plan.additionalDeposit) : funding ? BigInt('value' in funding.authorization ? funding.authorization.value : funding.authorization.permitted.amount) : 0n
      const deposit = BigInt(current.deposit) + additional
      if (deposit >= 1n << 128n) throw new Error('Deposit exceeds uint128.')
      if ('cumulativeAmount' in plan && BigInt(plan.cumulativeAmount) > deposit) throw new Error('Voucher exceeds the channel deposit.')
      if (additional > 0n) totalDeposit = deposit.toString()
      if (additional > 0n && deposit > BigInt(policy.maxDeposit!)) throw new Error('Deposit exceeds client deposit limit.')
      if (plan.action === 'voucher' && deposit - (resume ? BigInt(current.settled) : 0n) < BigInt(request.amount)) throw new Error('Channel deposit does not cover one service unit.')
    }
    if (cached) return cached
    if (typeof wallet.signRequest !== 'function') throw new Error('Session wallet must support request signing.')
    const serialize = async (input: S.Payload) => {
      const payload = S.PayloadSchema.parse(input)
      if ('type' in payload && !(request.methodDetails.credentialTypes ?? ['hash']).includes(payload.type)) throw new Error('Session credential type not advertised.')
      if ('cumulativeAmount' in payload && BigInt(payload.cumulativeAmount) > BigInt(P.Uint128Schema.parse(parameters.maxCumulativeAmount))) throw new Error('Voucher exceeds client cumulative limit.')
      if (resume && payload.channelId !== resume) throw new Error('Resume channel mismatch.')
      if (payload.action !== plan.action || ('channelId' in plan && payload.channelId !== plan.channelId) ||
          ('cumulativeAmount' in plan && (!('cumulativeAmount' in payload) || payload.cumulativeAmount !== plan.cumulativeAmount))) throw new Error('Wallet did not execute the approved payment plan.')
      S.assertClientPolicy(plan, policy)
      const authorized = await authorizeSessionRequest({ ...challenge, request }, payload, data => wallet.signRequest(data, payload.action))
      S.assertClientPolicy(plan, policy)
      return Credential.serialize(Credential.from({ challenge, payload: authorized, source: P.formatSource(parameters.payer, request.methodDetails.chainId) }))
    }
    const automaticFunding = !parameters.preparePayment && (plan.action === 'open' || plan.action === 'topUp' || (plan.action === 'voucher' && plan.deposit))
    const operationKey = automaticFunding ? automaticKey : undefined
    const attempt = typeof saved === 'object' && saved ? saved.attempt : crypto.randomUUID()
    const recovering = prior !== null && !!operationKey
    if (operationKey && !recovering) {
      const installed = await receipts.update(operationKey, current => current === null
        ? { op: 'set', value: { pending: true, attempt, plan, ...(totalDeposit ? { totalDeposit } : {}) }, result: true }
        : { op: 'noop', result: false })
      if (!installed) return createCredential(challenge, voucherOnly)
    }
    if (recovering && (!wallet.recoverFunding || fundingType !== 'hash')) throw new TransactionOutcomeUnknownError()
    let credential: string | undefined
    const complete = async (funded: S.Payload) => {
      credential = await serialize(funded)
      if (operationKey) {
        const signed = credential
        credential = await receipts.update(operationKey, current => {
          const entry = current as FundingAttempt | string | null
          if (typeof entry === 'string') return { op: 'noop', result: entry }
          if (!entry || entry.attempt !== attempt) throw new TransactionOutcomeUnknownError()
          if (entry.credential) return { op: 'noop', result: entry.credential }
          return { op: 'set', value: { ...entry, pending: false, plan, credential: signed }, result: signed }
        })
      }
    }
    try {
      const payload = recovering && 'type' in plan && plan.type === 'hash'
        ? await wallet.recoverFunding!(request, plan, policy, complete)
        : await wallet.createPayload(request, plan, policy, complete)
      if (credential === undefined) await complete(payload)
      return credential!
    } catch (error) {
      // Another worker may have confirmed and released the wallet journal while we waited.
      if (operationKey) {
        const finished = await receipts.get(operationKey) as FundingAttempt | string | null
        if (typeof finished === 'string') return finished
        if (finished?.credential) return finished.credential
        if (error instanceof TransactionNotSubmittedError || error instanceof TransactionRevertedError || fundingType !== 'hash') {
          await receipts.update(operationKey, raw => {
            const entry = raw as FundingAttempt | string | null
            return entry && typeof entry !== 'string' && !entry.credential && entry.attempt === attempt
              ? { op: 'delete', result: undefined } : { op: 'noop', result: undefined }
          })
        }
      }
      throw error
    }
  }
  const method = Method.toClient(S.method, { createCredential: ({ challenge }) => createCredential(challenge) })
  const wallet = parameters.wallet
  return Object.assign(method, {
    recordReceipt,
    async updateVoucher(url: string | URL, challenge: Challenge, fetchControl = globalThis.fetch) {
      const header = credentialHeader(challenge.header)
      const authorization = await createCredential(challenge, true)
      const response = await fetchControl(url, { method: 'HEAD', redirect: 'error', headers: { [header]: authorization } })
      return recordReceipt(response, challenge)
    },
    async close(id: Hex, amount: string) {
      S.assertClientPolicy({ action: 'close', channelId: id, cumulativeAmount: amount }, { maxCumulativeAmount: parameters.maxCumulativeAmount })
      const channel = await wallet.adapter.channel(id)
      if (!channel || channel.finalized || !P.isSameAddress(channel.payer, parameters.payer) || BigInt(amount) > BigInt(channel.deposit)) throw new Error('Invalid final voucher.')
      if (!wallet.close) throw new Error('Wallet does not support cooperative close.')
      return wallet.close(id, amount)
    },
    requestClose(id: Hex) {
      if (!wallet.requestClose) throw new Error('Wallet does not support forced close.')
      return wallet.requestClose(P.Bytes32Schema.parse(id))
    },
    withdraw(id: Hex) {
      if (!wallet.withdraw) throw new Error('Wallet does not support withdrawal.')
      return wallet.withdraw(P.Bytes32Schema.parse(id))
    },
    cleanup: () => wallet.cleanup?.(),
  })
}

/** Authenticate a manually prepared payload without changing its settlement signature. */
export async function authorizeSessionRequest(challenge: S.Challenge, payload: S.Payload, signTypedData: P.TypedSigner): Promise<S.Payload> {
  const nonce = `0x${Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('')}` as Hex
  const signature = await signTypedData(S.requestAuthorizationTypedData(challenge, payload, nonce))
  return S.PayloadSchema.parse({ ...payload, requestAuthorization: { nonce, signature } })
}

export async function signVoucher(parameters: {
  chainId: number; escrowContract: string; channelId: Hex; cumulativeAmount: string;
  signTypedData: P.TypedSigner
}): Promise<Extract<S.Payload, { action: 'voucher' }>> {
  const signature = await parameters.signTypedData(P.voucherTypedData(parameters))
  P.assertSignature(signature)
  return { action: 'voucher', channelId: parameters.channelId, cumulativeAmount: parameters.cumulativeAmount, signature }
}
