import { Credential, Method, Store } from 'mppx'
import { credentialHeader, matchesBinding, serializeBinding } from '../protocol/Http.js'
import { keccak256, toBytes, type Hex } from 'viem'
import * as C from '../protocol/Charge.js'
import * as P from '../protocol/Primitives.js'
import { TransactionNotSubmittedError, TransactionRevertedError, TransactionOutcomeUnknownError } from '../protocol/Errors.js'

export type ChargeParameters = {
  adapter: C.Adapter
  chainIds: readonly number[]
  currencies: readonly string[]
  /** Trusted primary and split recipients, checked before any signing or broadcast. */
  recipients: readonly string[]
  maxAtomicAmount: string
  credentialTypes?: readonly C.CredentialType[]
  /** Trusted contracts/spenders; never approve a contract obtained only from a challenge. */
  permit2?: { address?: string; spender: string }
  /** Persist charge attempts by merchant order across retries and client restarts. */
  paymentStore?: Store.AtomicStore
  /** Stable application order ID when the merchant does not send externalId. */
  orderId?: (challenge: C.Challenge) => string | undefined
  /** Return true only after independently establishing that the earlier credential cannot settle. */
  confirmUnpaid?: (previousCredential: string, challenge: C.Challenge) => Promise<boolean>
  confirm?: (terms: { request: C.Request; transfers: P.Transfer[]; smallPrimaryRemainder: boolean }) => Promise<boolean>
  /** Return a fully signed application transaction for this challenge. */
  signedTransaction?: (challenge: C.Challenge) => Promise<string>
  authorizationDomain?: P.AuthorizationDomain
}
export function charge(parameters: ChargeParameters) {
  const payments = parameters.paymentStore ?? Store.memory()
  const currencies = parameters.currencies.map(currency => P.TokenAddressSchema.parse(currency))
  const recipients = parameters.recipients.map(P.normalizeAddress)
  if (!recipients.length) throw new Error('Configure at least one trusted payment recipient.')
  return Method.toClient(C.method, {
    async createCredential({ challenge }) {
      credentialHeader(challenge.header)
      C.assertChallengeActive(challenge)
      // The request schema intentionally ignores unknown extension fields.
      if (Object.hasOwn(challenge.request, 'expires')) throw new Error('Charge request must not contain expires.')
      const request = C.RequestSchema.parse(challenge.request)
      const { adapter } = parameters
      await adapter.checkNetwork?.()
      if (!parameters.chainIds.includes(request.methodDetails.chainId) || adapter.chainId !== request.methodDetails.chainId) throw new Error('Unsupported TRON chain.')
      if (!currencies.some(c => P.isSameAddress(c, request.currency))) throw new Error('Token is not allowed.')
      if (BigInt(request.amount) > BigInt(P.Uint256Schema.parse(parameters.maxAtomicAmount))) throw new Error('Charge exceeds maxAtomicAmount.')
      const transfers = C.transfers(request)
      if (transfers.some(t => !recipients.some(r => P.isSameAddress(r, t.to)))) throw new Error('Payment recipient is not allowed.')
      const payer = P.normalizeAddress(adapter.payer ?? '')
      const c = { ...challenge, request }
      if (parameters.confirm && !await parameters.confirm({ request: structuredClone(request), transfers: structuredClone(transfers),
        smallPrimaryRemainder: transfers.length > 1 && BigInt(transfers[0]!.amount) * 10n < BigInt(request.amount) })) throw new Error('Payment declined.')
      const orderId = request.externalId ?? parameters.orderId?.(c)
      const operation = orderId ? ['order', orderId] : ['challenge', challenge.id]
      const paymentKey = `tron:client:charge:${keccak256(toBytes(JSON.stringify([adapter.chainId, challenge.realm, payer, operation])))}`
      const terms = JSON.stringify([request.currency, transfers])
      type Payment = { terms: string; hash?: Hex; credential?: string; challenge?: string }
      let existing = await payments.get(paymentKey) as Payment | null
      if (existing && existing.terms !== terms) throw new Error('Payment terms changed for the same operation.')
      const binding = serializeBinding(challenge)
      const types = request.methodDetails.credentialTypes.filter(t => {
        if (t === 'hash' && !parameters.credentialTypes?.includes(t)) return false
        if (parameters.credentialTypes && !parameters.credentialTypes.includes(t)) return false
        if (request.methodDetails.splits?.length && t !== 'permit2') return false
        if (t === 'permit2') return Boolean(adapter.signTypedData && parameters.permit2 &&
          request.methodDetails.permit2Address && request.methodDetails.spender &&
          P.isSameAddress(P.permit2Address(adapter.chainId, parameters.permit2.address), request.methodDetails.permit2Address) &&
          P.isSameAddress(parameters.permit2.spender, request.methodDetails.spender))
        if (t === 'authorization') return Boolean(adapter.signTypedData && parameters.authorizationDomain)
        return Boolean(adapter.createTransaction || (t === 'transaction' && parameters.signedTransaction))
      })
      const checkedCredential = (credential: string) => {
        if (!types.includes(C.PayloadSchema.parse(Credential.deserialize(credential).payload).type)) throw new Error('Saved credential type is outside the current payment policy.')
        return credential
      }
      if (existing?.credential) {
        if (matchesBinding(existing.challenge, binding)) return checkedCredential(existing.credential)
        const prior = existing.credential
        if (!await parameters.confirmUnpaid?.(prior, c)) throw new TransactionOutcomeUnknownError()
        const cleared = await payments.update(paymentKey, raw => (raw as Payment | null)?.credential === prior
          ? { op: 'delete', result: true } : { op: 'noop', result: false })
        if (!cleared) throw new TransactionOutcomeUnknownError()
        existing = null
      }
      if (existing && !existing.hash) throw new TransactionOutcomeUnknownError()
      let type = existing ? types.find(t => t === 'hash') : types[0]
      if (existing && !type) throw new TransactionOutcomeUnknownError(existing.hash)
      if (type === 'permit2') {
        const state = await adapter.tokenState(request.currency, payer, request.methodDetails.permit2Address)
        if (state.balance < BigInt(request.amount)) throw new Error('Insufficient token balance.')
        if (state.allowance < BigInt(request.amount)) {
          type = types.find(t => t !== 'permit2')
          if (!type) throw new Error('Insufficient Permit2 approval.')
        }
      }
      if (!type) throw new Error('No supported credential type.')
      C.assertType(request, type)
      let payload: C.Payload
      if (type === 'permit2') {
        const nonce = BigInt(`0x${Array.from(globalThis.crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('')}`)
        if (await adapter.nonceUsed(request.methodDetails.permit2Address!, payer, nonce)) throw new Error('Permit nonce already used.')
        const unsigned = {
          type: 'permit2' as const,
          permit: { permitted: C.transfers(request).map(t => ({ token: request.currency, amount: t.amount })), nonce: nonce.toString(), deadline: deadline(challenge.expires) },
          transferDetails: C.transfers(request).map(t => ({ to: t.to, requestedAmount: t.amount })),
          witness: { challengeHash: P.challengeHash(challenge), externalId: request.externalId ?? '' },
          signature: '0x' as Hex,
        }
        payload = { ...unsigned, signature: await adapter.signTypedData!(C.permitTypedData(c, unsigned)) }
      } else if (type === 'authorization') {
        const authorization = { from: payer, to: request.recipient, value: request.amount, validAfter: '0', validBefore: deadline(challenge.expires), nonce: P.challengeHash(challenge) }
        payload = { type, ...authorization, signature: await adapter.signTypedData!(P.transferAuthorizationTypedData({
          chainId: adapter.chainId, token: request.currency, domain: parameters.authorizationDomain!, authorization,
        })) }
      } else if (type === 'hash') {
        C.assertChallengeActive(challenge)
        let hash = existing?.hash
        if (!hash) {
          const reserved = await payments.update(paymentKey, raw => raw === null ? { op: 'set', value: { terms }, result: true } : { op: 'noop', result: false })
          if (!reserved) throw new TransactionOutcomeUnknownError()
          try { hash = P.TransactionIdSchema.parse(await adapter.createTransaction!(request, true)) }
          catch (error) {
            if (error instanceof TransactionNotSubmittedError || error instanceof TransactionRevertedError) await payments.delete(paymentKey)
            else if (error instanceof TransactionOutcomeUnknownError && error.hash) await payments.put(paymentKey, { terms, hash: error.hash })
            throw error
          }
          try { await payments.put(paymentKey, { terms, hash }) }
          catch (cause) { throw new TransactionOutcomeUnknownError(hash, cause) }
        }
        payload = { type, hash }
      } else {
        C.assertChallengeActive(challenge)
        const signature = parameters.signedTransaction ? await parameters.signedTransaction(c) : await adapter.createTransaction!(request, false, challenge.expires)
        payload = { type, signature }
        if (parameters.signedTransaction) await adapter.simulate(c, payload, payer)
      }
      try {
        payload = C.PayloadSchema.parse(payload)
        await C.validatePayload({ challenge: c, payload, payer, authorizationDomain: parameters.authorizationDomain, contractSignature: adapter.contractSignature })
        const credential = Credential.serialize(Credential.from({ challenge, payload: C.wirePayload(payload), source: P.formatSource(payer, adapter.chainId) }))
        if (payload.type === 'hash') return credential
        // Publish exactly one signed credential for this operation, even across clients.
        return await payments.update(paymentKey, raw => {
          if (raw === null) return { op: 'set', value: { terms, challenge: binding, credential }, result: credential }
          const saved = raw as Payment
          if (saved.terms === terms && matchesBinding(saved.challenge, binding) && saved.credential) return { op: 'noop', result: checkedCredential(saved.credential) }
          throw new TransactionOutcomeUnknownError(saved.hash)
        })
      } catch (error) {
        if (payload.type === 'hash') throw new TransactionOutcomeUnknownError(payload.hash, error)
        throw error
      }
    },
  })
}
function deadline(expires?: string): string {
  const value = Math.floor(Math.min(Date.now() + 300_000, expires ? Date.parse(expires) : Infinity) / 1000)
  if (!Number.isSafeInteger(value) || value <= Date.now() / 1000) throw new Error('Challenge has expired.')
  return value.toString()
}
