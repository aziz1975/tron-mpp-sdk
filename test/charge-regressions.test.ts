import { Challenge, Credential, Errors, Receipt, Store } from 'mppx'
import { IncomingMessage, ServerResponse } from 'node:http'
import { inspect } from 'node:util'
import { Socket } from 'node:net'
import { privateKeyToAccount } from 'viem/accounts'
import { encodeFunctionData, parseAbi, stringToHex, type Hex, type TypedDataDefinition } from 'viem'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as C from '../src/protocol/Charge.js'
import * as P from '../src/protocol/Primitives.js'
import { TransactionNotSubmittedError, TransactionOutcomeUnknownError, TransactionRevertedError } from '../src/protocol/Errors.js'
import { charge as clientCharge } from '../src/client/Charge.js'
import { charge as serverCharge } from '../src/server/Charge.js'
import { Mppx } from '../src/server/index.js'
import { Mppx as ClientMppx } from '../src/client/index.js'
import { createChargeAdapter } from '../src/tronweb/Charge.js'
import { verifyTransfers } from '../src/tronweb/Token.js'
import type { TronTransport } from '../src/tronweb/Transport.js'
import { createTronWebTransport } from '../src/tronweb/Transport.js'
import { utils, type TronWeb, type Types } from 'tronweb'
import { encodeSignedTransaction } from '../src/tronweb/Transaction.js'

const account = privateKeyToAccount(`0x${'11'.repeat(32)}`)
const other = privateKeyToAccount(`0x${'22'.repeat(32)}`)
const token = P.normalizeAddress(`0x${'33'.repeat(20)}`)
const recipient = P.normalizeAddress(`0x${'44'.repeat(20)}`)
const permit2 = P.normalizeAddress(`0x${'55'.repeat(20)}`)
const hash = `0x${'aa'.repeat(32)}` as Hex
const chainId = P.chains.nile
const source = P.formatSource(account.address, chainId)
const journalKey = (id: string) => `tron:charge:challenge:${chainId}:${id}`
function challenge(type: C.CredentialType = 'transaction'): C.Challenge {
  return { id: 'charge-regression', realm: 'api.test', expires: new Date(Date.now() + 120_000).toISOString(), request: {
    amount: '100', currency: token, recipient, methodDetails: { chainId, credentialTypes: [type], permit2Address: permit2, spender: recipient },
  } }
}
function adapter() {
  return {
    relayer: recipient, checkSigner: async () => {},
    async prepare(c: C.Challenge, p: Exclude<C.Payload, { type: 'hash' }>, payer: P.Transfer['to']) { return { hash, broadcast: () => this.submit(c, p, payer) } },
    chainId, payer: account.address,
    signTypedData: vi.fn((data: P.TypedData) => account.signTypedData(data as TypedDataDefinition)),
    tokenState: vi.fn(async () => ({ balance: 1000n, allowance: 1000n })), nonceUsed: vi.fn(async () => false),
    transactionPayer: vi.fn(async () => account.address),
    simulate: vi.fn(async (_c: C.Challenge, _p: C.Payload, _payer: P.Transfer['to']) => {}),
    submit: vi.fn(async (_c: C.Challenge, _p: Exclude<C.Payload, { type: 'hash' }>, _payer: P.Transfer['to']) => hash),
    verify: vi.fn(async (h: Hex, _r: C.Request, _payer?: P.Transfer['to']): Promise<P.Settlement> => ({ hash: h })),
    createTransaction: vi.fn(async (_r: C.Request, broadcast: boolean) => broadcast ? hash : '0xaabb'),
  }
}
function client(a = adapter(), recipients: string[] = [recipient], credentialTypes?: readonly C.CredentialType[]) {
  return clientCharge({ adapter: a, chainIds: [chainId], currencies: [token], recipients, maxAtomicAmount: '100', permit2: { address: permit2, spender: recipient }, authorizationDomain: { name: 'Token', version: '2' }, ...(credentialTypes ? { credentialTypes } : {}) })
}
const echo = (c: C.Challenge) => ({ ...c, method: 'tron' as const, intent: 'charge' as const })
const transaction: C.Payload = { type: 'transaction', signature: '0xaabb' }
function verification(c: C.Challenge, payload: C.Payload = transaction, payerSource: string | undefined = source) {
  return { credential: { challenge: echo(c), payload, ...(payerSource ? { source: payerSource } : {}) }, request: c.request }
}
function fixture(type: C.CredentialType = 'transaction', store: Store.AtomicStore = Store.memory()) {
  const a = adapter(), c = challenge(type)
  const parameters = { adapter: a, store, chainId, currency: token, recipient, credentialTypes: [type],
    permit2: { address: permit2, spender: recipient }, authorizationDomain: { name: 'Token', version: '2' }, authorizeHash: () => account.address }
  return { a, c, store, parameters, method: serverCharge(parameters) }
}
afterEach(() => vi.useRealTimers())

describe('charge startup', () => {
  it('rejects an unsupported chain ID at construction', () => {
    const { parameters, a } = fixture()
    const unknown = chainId + 1
    expect(() => serverCharge({ ...parameters, chainId: unknown, adapter: { ...a, chainId: unknown } })).toThrow(/unsupported TRON chainId/i)
  })
  it('starts configuration checks before traffic and shares their result with the route', async () => {
    const { parameters, a } = fixture()
    let refuse!: (error: Error) => void
    const checkConfiguration = vi.fn(() => new Promise<void>((_, reject) => { refuse = reject }))
    const method = serverCharge({ ...parameters, adapter: { ...a, checkConfiguration } })
    await Promise.resolve()
    expect(checkConfiguration).toHaveBeenCalledWith(token, false)
    const route = Mppx.create({ secretKey: '0123456789abcdef0123456789abcdef', methods: [method] }).charge({ amount: '100' })
    const response = route(new Request('https://api.test/paid'))
    refuse(new Error('TRON endpoint chain ID mismatch.'))
    await expect(method.ready).rejects.toThrow(/chain ID mismatch/)
    const result = await response
    if (result.status === 200) throw new Error('Expected a startup failure.')
    expect(result.challenge.status).toBe(500)
    expect(result.challenge.headers.has('WWW-Authenticate')).toBe(false)
    expect(checkConfiguration).toHaveBeenCalledTimes(1)
  })
})

describe('charge client payment policy', () => {
  it('emits Base58 challenge terms and rejects invalid split offers before issuance', async () => {
    const f = fixture('permit2')
    const route = Mppx.create({ secretKey: '0123456789abcdef0123456789abcdef', methods: [f.method] }).charge
    const result = await route({ amount: '100' })(new Request('https://api.test/paid'))
    if (result.status !== 402) throw new Error('Expected a challenge.')
    expect(Challenge.fromResponse(result.challenge).request).toMatchObject({ currency: P.toBase58Address(token), recipient: P.toBase58Address(recipient) })
    expect(() => C.method.schema.request.parse({ ...f.c.request, methodDetails: { ...f.c.request.methodDetails, splits: [{ recipient, amount: '100' }] } })).toThrow(/Splits/)
    expect(P.parseSource(source.replace(String(chainId), `0x${chainId.toString(16)}`), chainId)).toBe(account.address)
    expect(C.HashPayloadSchema.parse({ type: 'hash', hash: hash.slice(2).toUpperCase() }).hash).toBe(hash)
  })
  it.each(['transaction', 'permit2', 'authorization'] as const)('reuses the signed %s credential and blocks another attempt under a fresh challenge', async type => {
    const a = adapter(), c = echo(challenge(type)), paymentStore = Store.memory()
    c.request.externalId = 'invoice-425'
    const options = { adapter: a, chainIds: [chainId], currencies: [token], recipients: [recipient], maxAtomicAmount: '100',
      permit2: { address: permit2, spender: recipient }, authorizationDomain: { name: 'Token', version: '2' }, paymentStore }
    const first = await clientCharge(options).createCredential({ challenge: c })
    const restarted = clientCharge(options)
    expect(await restarted.createCredential({ challenge: c })).toBe(first)
    const fresh = { ...c, id: 'replacement' }
    await expect(restarted.createCredential({ challenge: fresh })).rejects.toMatchObject({ status: 503 })
    const confirmUnpaid = vi.fn(async () => true)
    const next = await clientCharge({ ...options, confirmUnpaid }).createCredential({ challenge: fresh })
    expect(confirmUnpaid).toHaveBeenCalledWith(first, expect.objectContaining({ id: fresh.id }))
    expect(Credential.deserialize(next).challenge.id).toBe(fresh.id)
  })
  it('requires an explicit server store', () => {
    const f = fixture()
    // @ts-expect-error exercise JavaScript callers too
    expect(() => serverCharge({ ...f.parameters, store: undefined })).toThrow(/atomic replay store/)
  })
  it('requires source for a Permit2 credential before settlement', async () => {
    const f = fixture('permit2')
    const header = await client(f.a).createCredential({ challenge: echo(f.c) })
    const payload = C.PayloadSchema.parse(Credential.deserialize(header).payload)
    await expect(f.method.verify(verification(f.c, payload, ''))).rejects.toThrow(/source/)
    expect(f.a.submit).not.toHaveBeenCalled()
  })
  it('reuses the saved hash for retries of a client-broadcast order', async () => {
    const f = fixture('hash')
    const method = client(f.a, [recipient], ['hash'])
    const first = await method.createCredential({ challenge: echo(f.c) })
    const second = await method.createCredential({ challenge: echo(f.c) })
    expect(Credential.deserialize(first).payload).toEqual({ type: 'hash', hash: hash.slice(2) })
    expect(Credential.deserialize(second).payload).toEqual(Credential.deserialize(first).payload)
    expect(f.a.createTransaction).toHaveBeenCalledTimes(1)
  })
  it('broadcasts a hash charge only when the client opts in', async () => {
    const a = adapter(), c = echo(challenge('hash'))
    await expect(client(a).createCredential({ challenge: c })).rejects.toThrow(/No supported credential type/)
    expect(a.createTransaction).not.toHaveBeenCalled()
    await expect(client(a, [recipient], ['hash']).createCredential({ challenge: c })).resolves.toBeTypeOf('string')
    expect(a.createTransaction).toHaveBeenCalledWith(c.request, true)
  })
  it('requires a nonempty recipient allowlist', () => {
    expect(() => client(adapter(), [])).toThrow(/recipient/)
  })
  it.each(['permit2', 'authorization', 'transaction', 'hash'] as const)('rejects an unfamiliar primary recipient before any %s payment', async type => {
    const a = adapter(), c = challenge(type)
    c.request.recipient = other.address
    await expect(client(a).createCredential({ challenge: echo(c) })).rejects.toThrow(/recipient/)
    expect(a.signTypedData).not.toHaveBeenCalled()
    expect(a.createTransaction).not.toHaveBeenCalled()
  })
  it('rejects an unfamiliar split recipient before signing and accepts explicitly trusted splits', async () => {
    const a = adapter(), c = challenge('permit2')
    c.request.methodDetails.splits = [{ recipient: other.address, amount: '90' }]
    await expect(client(a).createCredential({ challenge: echo(c) })).rejects.toThrow(/recipient/)
    expect(a.signTypedData).not.toHaveBeenCalled()
    const header = await client(a, [P.toBase58Address(recipient), P.toBase58Address(other.address)]).createCredential({ challenge: echo(c) })
    const payload = C.Permit2PayloadSchema.parse(Credential.deserialize(header).payload)
    expect(payload.transferDetails.map(t => t.requestedAmount)).toEqual(['10', '90'])
  })
  it.each(['permit2', 'authorization', 'transaction', 'hash'] as const)('rejects expired %s challenges before signing or broadcasting', async type => {
    const a = adapter(), c = challenge(type)
    c.expires = new Date(Date.now() - 1).toISOString()
    await expect(client(a).createCredential({ challenge: echo(c) })).rejects.toThrow(/expired/)
    expect(a.signTypedData).not.toHaveBeenCalled()
    expect(a.createTransaction).not.toHaveBeenCalled()
  })
  it('rejects duplicate request expiry before signing but permits unrelated extensions', async () => {
    const a = adapter(), c = echo(challenge())
    const wallet = client(a)
    for (const expires of [c.expires, new Date(0).toISOString(), null]) {
      const request = { ...c.request, expires }
      await expect(wallet.createCredential({ challenge: { ...c, request } })).rejects.toThrow(/expires/)
    }
    expect(a.createTransaction).not.toHaveBeenCalled()
    const request = { ...c.request, extension: 'ok' }
    await wallet.createCredential({ challenge: { ...c, request } })
    expect(a.createTransaction).toHaveBeenCalledTimes(1)
  })

  it('rejects malformed expiry and expiry reached during preflight', async () => {
    const a = adapter(), c = challenge('permit2')
    c.expires = 'invalid'
    await expect(client(a).createCredential({ challenge: echo(c) })).rejects.toThrow(/expiry/)
    vi.useFakeTimers()
    const active = challenge('permit2')
    a.tokenState.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 121_000)
      return { balance: 1000n, allowance: 1000n }
    })
    await expect(client(a).createCredential({ challenge: echo(active) })).rejects.toThrow(/expired/)
    expect(a.signTypedData).not.toHaveBeenCalled()
  })
})

describe('charge settlement recovery', () => {
  it('blocks a hash proof on a second challenge while the same signed transaction is being sent', async () => {
    const f = fixture()
    let entered!: () => void, finish!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const release = new Promise<void>(resolve => { finish = resolve })
    const method = serverCharge({ ...f.parameters, adapter: { ...f.a, prepare: async () => ({ hash, broadcast: async () => { entered(); await release; return hash } }) } })
    const first = method.verify(verification(f.c))
    await started
    try {
      const second = serverCharge({ ...f.parameters, credentialTypes: ['hash'] })
      const c = { ...challenge('hash'), id: 'second' }
      await expect(second.verify(verification(c, { type: 'hash', hash }))).rejects.toMatchObject({ status: 402 })
    } finally { finish() }
    expect(await first).toMatchObject({ reference: hash.slice(2) })
  })
  it('persists a prepared hash before broadcast and reconciles after losing the RPC response', async () => {
    const f = fixture()
    const broadcast = vi.fn(async () => {
      expect(await f.store.get(journalKey(f.c.id))).toMatchObject({ status: 'submitted', hash })
      throw new Error('Connection closed after submission')
    })
    const method = serverCharge({ ...f.parameters, adapter: { ...f.a, prepare: async () => ({ hash, broadcast }) } })
    await method.validate!(verification(f.c))
    expect(await f.store.get(journalKey(f.c.id))).toBeNull()
    expect(broadcast).not.toHaveBeenCalled()
    await expect(method.verify(verification(f.c))).rejects.toMatchObject({ status: 503, hash })
    await expect(serverCharge(f.parameters).reconcile(f.c.id)).resolves.toMatchObject({ reference: hash.slice(2) })
    expect(broadcast).toHaveBeenCalledTimes(1)
  })
  it('recovers Permit2 settlement after its nonce was consumed and the token balance changed', async () => {
    const f = fixture('permit2')
    const header = await client(f.a).createCredential({ challenge: echo(f.c) })
    const payload = C.PayloadSchema.parse(Credential.deserialize(header).payload)
    f.a.verify.mockRejectedValueOnce(new TransactionOutcomeUnknownError(hash))
    await expect(f.method.verify(verification(f.c, payload))).rejects.toMatchObject({ status: 503 })
    f.a.nonceUsed.mockResolvedValue(true)
    f.a.tokenState.mockResolvedValue({ balance: 0n, allowance: 0n })
    await expect(serverCharge(f.parameters).verify(verification(f.c, payload))).resolves.toMatchObject({ reference: hash.slice(2) })
    expect(f.a.submit).toHaveBeenCalledTimes(1)
    expect(f.a.simulate).toHaveBeenCalledTimes(1)
  })
  it('rechecks a submitted hash after confirmation timeout across method recreation without broadcasting twice', async () => {
    const f = fixture()
    f.a.verify.mockRejectedValueOnce(new TransactionOutcomeUnknownError(hash))
    await expect(f.method.verify(verification(f.c))).rejects.toMatchObject({ status: 503, hash })
    await expect(serverCharge(f.parameters).verify(verification(f.c))).resolves.toMatchObject({ reference: hash.slice(2) })
    expect(f.a.submit).toHaveBeenCalledTimes(1)
    expect(f.a.simulate).toHaveBeenCalledTimes(1)
    expect(f.a.verify).toHaveBeenCalledTimes(2)
    await expect(f.method.verify(verification(f.c))).rejects.toMatchObject({ status: 402 })
  })
  it('saves the known hash from ambiguous submission and reconciles after challenge expiry', async () => {
    const f = fixture()
    f.a.submit.mockRejectedValueOnce(new TransactionOutcomeUnknownError(hash))
    await expect(f.method.verify(verification(f.c))).rejects.toMatchObject({ status: 503 })
    expect(await f.store.get(journalKey(f.c.id))).toMatchObject({ status: 'submitted', hash })
    vi.useFakeTimers()
    vi.setSystemTime(Date.now() + 180_000)
    const receipt = await serverCharge(f.parameters).reconcile(f.c.id)
    expect(receipt).toMatchObject({ reference: hash.slice(2), challengeId: f.c.id })
    expect(await f.method.reconcile(f.c.id)).toEqual(receipt)
    const key = journalKey(f.c.id)
    const saved = await f.store.get(key) as Record<string, unknown>
    await f.store.put(key, { ...saved, receipt: { ...receipt, reference: hash } })
    expect(await f.method.reconcile(f.c.id)).toEqual(receipt)
    expect(f.a.submit).toHaveBeenCalledTimes(1)
    expect(f.a.verify).toHaveBeenCalledTimes(1)
  })
  it('retains the prepared hash on an unclassified failure and never broadcasts it again', async () => {
    const f = fixture()
    f.a.submit.mockRejectedValueOnce(new Error('timeout'))
    f.a.verify.mockRejectedValue(new TransactionOutcomeUnknownError(hash))
    await expect(f.method.verify(verification(f.c))).rejects.toMatchObject({ status: 503 })
    await expect(f.method.verify(verification(f.c))).rejects.toMatchObject({ status: 503 })
    await expect(f.method.reconcile(f.c.id)).rejects.toMatchObject({ status: 503 })
    expect(f.a.submit).toHaveBeenCalledTimes(1)
  })
  it('releases a provably unsubmitted reservation so the same credential can retry', async () => {
    const f = fixture()
    f.a.submit.mockRejectedValueOnce(new TransactionNotSubmittedError())
    await expect(f.method.verify(verification(f.c))).rejects.toMatchObject({ status: 402 })
    expect(await f.store.get(journalKey(f.c.id))).toBeNull()
    await expect(f.method.verify(verification(f.c))).resolves.toMatchObject({ reference: hash.slice(2) })
    expect(f.a.submit).toHaveBeenCalledTimes(2)
  })
  it('rejects a different signed credential or source against a submitted payment', async () => {
    const f = fixture()
    f.a.verify.mockRejectedValueOnce(new TransactionOutcomeUnknownError(hash))
    await expect(f.method.verify(verification(f.c))).rejects.toMatchObject({ status: 503 })
    await expect(f.method.verify(verification(f.c, { type: 'transaction', signature: '0xccdd' }))).rejects.toThrow(/reserved/)
    await expect(f.method.verify(verification(f.c, transaction, P.formatSource(other.address, chainId)))).rejects.toThrow(/reserved/)
    expect(f.a.verify).toHaveBeenCalledTimes(1)
    expect(f.a.submit).toHaveBeenCalledTimes(1)
  })
  it('allows only one successful HTTP verification when concurrent retries reconcile the same hash', async () => {
    const f = fixture()
    f.a.verify.mockRejectedValueOnce(new TransactionOutcomeUnknownError(hash))
    await expect(f.method.verify(verification(f.c))).rejects.toMatchObject({ status: 503 })
    const results = await Promise.allSettled([f.method.verify(verification(f.c)), serverCharge(f.parameters).verify(verification(f.c))])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(f.a.submit).toHaveBeenCalledTimes(1)
  })
  it('recovers after the transaction claim was written but saving the settled journal failed', async () => {
    const backing = Store.memory()
    let interrupt = true
    const store: Store.AtomicStore = { ...backing, async update(key, fn) {
      return backing.update(key, current => {
        const change = fn(current)
        if (interrupt && key.startsWith('tron:charge:challenge:') && change.op === 'set' && (change.value as { status?: string }).status === 'settled') {
          interrupt = false
          throw new Error('storage interruption')
        }
        return change
      })
    } }
    const f = fixture('transaction', store)
    await expect(f.method.verify(verification(f.c))).rejects.toMatchObject({ status: 500 })
    await expect(serverCharge(f.parameters).verify(verification(f.c))).resolves.toMatchObject({ reference: hash.slice(2) })
    expect(f.a.submit).toHaveBeenCalledTimes(1)
  })
  it('does not release a charge with a confirmed reverted transaction or resubmit on reconciliation', async () => {
    const f = fixture()
    f.a.verify.mockRejectedValueOnce(new TransactionRevertedError())
    await expect(f.method.verify(verification(f.c))).rejects.toMatchObject({ status: 402 })
    await expect(f.method.reconcile(f.c.id)).rejects.toThrow(/reverted/)
    await expect(f.method.verify(verification(f.c))).rejects.toThrow(/reverted/)
    expect(f.a.submit).toHaveBeenCalledTimes(1)
  })
  it('honors legacy consumed transaction markers', async () => {
    const f = fixture('hash')
    await f.store.put(`tron:charge:transaction:${chainId}:${hash}`, Date.now())
    await expect(f.method.verify(verification(f.c, { type: 'hash', hash }))).rejects.toThrow(/consumed/)
    expect(f.a.verify).not.toHaveBeenCalled()
  })
  it('returns a generic infrastructure error when the replay store cannot be read', async () => {
    const backing = Store.memory()
    const f = fixture('transaction', { ...backing, get: async () => { throw new Error('private storage detail') } })
    await expect(f.method.verify(verification(f.c))).rejects.toMatchObject({ status: 500, message: 'An internal payment error occurred.' })
    expect(f.a.submit).not.toHaveBeenCalled()
  })
  it('atomically rejects the same transaction used against two distinct challenges', async () => {
    const f = fixture('hash')
    const results = await Promise.allSettled([
      f.method.verify(verification(f.c, { type: 'hash', hash })),
      f.method.verify(verification({ ...f.c, id: 'other-charge' }, { type: 'hash', hash })),
    ])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  })
  it('rejects a confirmed receipt mismatch as 402 instead of treating it as an RPC timeout', async () => {
    const f = fixture()
    f.a.verify.mockRejectedValueOnce(new Errors.VerificationFailedError({ reason: 'Wrong token transfer' }))
    await expect(f.method.verify(verification(f.c))).rejects.toMatchObject({ status: 402 })
    await expect(f.method.reconcile(f.c.id)).rejects.toThrow(/Wrong token transfer/)
    expect(f.a.submit).toHaveBeenCalledTimes(1)
  })
  it.each(['transaction', 'hash', 'permit2'] as const)('recovers an interrupted %s proof installation after restart', async type => {
    const backing = Store.memory()
    let stop = true
    const store: Store.AtomicStore = { ...backing, async update(key, fn) {
      if (stop && key.startsWith(type === 'permit2' ? `tron:charge:${chainId}:permit2:` : 'tron:charge:transaction:')) {
        stop = false
        throw new Error('Interrupted write')
      }
      return backing.update(key, fn)
    } }
    const f = fixture(type, store)
    const payload = type === 'hash' ? { type, hash } as const : type === 'transaction' ? transaction
      : C.PayloadSchema.parse(Credential.deserialize(await client(f.a).createCredential({ challenge: echo(f.c) })).payload)
    await expect(f.method.verify(verification(f.c, payload))).rejects.toThrow()
    expect(await store.get(journalKey(f.c.id))).toMatchObject({ hash, status: 'pending' })
    const restarted = serverCharge(f.parameters)
    if (type === 'hash') await expect(restarted.reconcile(f.c.id)).resolves.toMatchObject({ reference: hash.slice(2) })
    else {
      await expect(restarted.reconcile(f.c.id)).rejects.toBeInstanceOf(TransactionNotSubmittedError)
      expect(f.a.submit).not.toHaveBeenCalled()
      await expect(restarted.verify(verification(f.c, payload))).resolves.toMatchObject({ reference: hash.slice(2) })
    }
  })
  it('preserves a known transaction hash in the error if saving submission state fails', async () => {
    const backing = Store.memory()
    const store: Store.AtomicStore = { ...backing, async update(key, fn) {
      return backing.update(key, current => {
        const change = fn(current)
        if (key.startsWith('tron:charge:challenge:') && change.op === 'set' && (change.value as { status?: string }).status === 'submitted') throw new Error('storage unavailable')
        return change
      })
    } }
    const f = fixture('transaction', store)
    await expect(f.method.verify(verification(f.c))).rejects.toMatchObject({ status: 503, hash })
    expect(f.a.submit).not.toHaveBeenCalled()
  })
})

describe('optional charge source', () => {
  it.each(['authorization', 'transaction', 'hash'] as const)('accepts a valid %s credential without source', async type => {
    const f = fixture(type)
    const header = await client(f.a, [recipient], [type]).createCredential({ challenge: echo(f.c) })
    const payload = C.PayloadSchema.parse(Credential.deserialize(header).payload)
    const options = verification(f.c, payload, '')
    await expect(f.method.verify(options)).resolves.toMatchObject({ reference: hash.slice(2) })
    if (type === 'hash') expect(f.a.verify).toHaveBeenCalledWith(hash, expect.anything(), account.address)
    else expect(f.a.submit).toHaveBeenCalledWith(expect.anything(), expect.anything(), account.address)
  })
  it('rejects a supplied source that conflicts with an EIP-3009 signer', async () => {
    const f = fixture('authorization')
    const header = await client(f.a).createCredential({ challenge: echo(f.c) })
    const payload = C.PayloadSchema.parse(Credential.deserialize(header).payload)
    await expect(f.method.verify(verification(f.c, payload, P.formatSource(other.address, chainId)))).rejects.toThrow(/mismatch/)
    expect(f.a.submit).not.toHaveBeenCalled()
  })
  it('checks token/to/amount without source and still enforces a supplied payer on hash receipts', () => {
    const topic = 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
    const word = (address: string) => address.slice(2).padStart(64, '0')
    const info = { log: [{ address: token.slice(2), topics: [topic, word(other.address), word(recipient)], data: (100n).toString(16).padStart(64, '0') }] }
    verifyTransfers(info, token, undefined, [{ to: recipient, amount: '100' }])
    expect(() => verifyTransfers(info, token, account.address, [{ to: recipient, amount: '100' }])).toThrow()
    expect(() => verifyTransfers(info, token, undefined, [{ to: recipient, amount: '101' }])).toThrow()
  })
  it('recovers transaction owners through the charge adapter', async () => {
    const t = { chainId, inspectTransaction: vi.fn(async () => ({ hash, from: account.address, to: token, data: encodeFunctionData({ abi: parseAbi(['function transfer(address,uint256)']), functionName: 'transfer', args: [recipient, 100n] }) })) } as unknown as TronTransport
    expect(await createChargeAdapter(t).transactionPayer!('{}')).toBe(account.address)
    expect(t.inspectTransaction).toHaveBeenCalledWith('{}')
  })
})

describe('hash charge authorization', () => {
  it('advertises transaction credentials by default and requires an authorizer to enable hashes', async () => {
    const a = adapter(), options = { store: Store.memory(), adapter: a, chainId, currency: token, recipient }
    expect(() => serverCharge({ ...options, credentialTypes: ['hash'] })).toThrow(/authorizeHash/)
    const method = serverCharge(options)
    const route = Mppx.create({ secretKey: '0123456789abcdef0123456789abcdef', methods: [method] }).charge({ amount: '100' })
    const result = await route(new Request('https://api.test/paid'))
    if (result.status !== 402) throw new Error('Expected charge challenge.')
    expect(C.RequestSchema.parse(Challenge.fromResponse(result.challenge).request).methodDetails.credentialTypes).toEqual(['transaction'])
    await expect(method.verify(verification(challenge('hash'), { type: 'hash', hash }))).rejects.toThrow(/Unconfigured credential type/)
    expect(a.verify).not.toHaveBeenCalled()
  })

  it('binds the hash to an authenticated order and verifies the receipt against the trusted payer', async () => {
    const a = adapter()
    const method = serverCharge({ store: Store.memory(), adapter: a, chainId, currency: token, recipient, credentialTypes: ['hash'],
      authorizeHash: ({ challenge, hash: submitted, capturedRequest }) =>
        capturedRequest?.headers.get('x-test-account') === 'authenticated' && challenge.request.externalId === 'order-1' && submitted === hash
          ? account.address : null })
    const route = Mppx.create({ secretKey: '0123456789abcdef0123456789abcdef', methods: [method] }).charge({ amount: '100', externalId: 'order-1' })
    const url = 'https://api.test/paid', result = await route(new Request(url))
    if (result.status !== 402) throw new Error('Expected charge challenge.')
    const issued = Challenge.fromResponse(result.challenge)
    const call = (submitted: Hex, identity?: string, authenticated = true) => {
      const headers = new Headers({ Authorization: Credential.serialize(Credential.from({
        challenge: issued, payload: { type: 'hash', hash: submitted }, ...(identity ? { source: identity } : {}),
      })) })
      if (authenticated) headers.set('x-test-account', 'authenticated')
      return route(new Request(url, { headers }))
    }
    expect((await call(hash, source, false)).status).toBe(402)
    expect((await call(`0x${'bb'.repeat(32)}`)).status).toBe(402)
    expect((await call(hash, P.formatSource(other.address, chainId))).status).toBe(402)
    expect(a.verify).not.toHaveBeenCalled()
    expect((await call(hash)).status).toBe(200)
    expect(a.verify).toHaveBeenCalledWith(hash, expect.objectContaining({ externalId: 'order-1' }), account.address)
  })
})

describe('TronWeb charge simulations', () => {
  function simulationTransport(response: object) {
    const sign = vi.fn()
    const request = vi.fn(async () => response)
    const wallet = {
      defaultAddress: { base58: P.toBase58Address(recipient) },
      fullNode: { request },
      transactionBuilder: {
        triggerSmartContract: async () => ({ result: { result: true }, transaction: { raw_data: { fee_limit: 100 } } }),
      },
      trx: { sign },
    } as unknown as TronWeb
    return { transport: createTronWebTransport(wallet, { chainId }), request, sign }
  }

  async function relay(type: 'permit2' | 'authorization', response: object) {
    const f = fixture(type)
    const { transport } = simulationTransport(response)
    f.a.simulate.mockImplementation(createChargeAdapter(transport).simulate)
    const route = Mppx.create({ secretKey: '0123456789abcdef0123456789abcdef', methods: [f.method] }).charge({ amount: '100' })
    const url = 'https://api.test/paid'
    const initial = await route(new Request(url))
    if (initial.status !== 402) throw new Error('Expected challenge')
    const method = client(f.a)
    const challenge = Challenge.fromResponse(initial.challenge, { methods: [method] })
    const authorization = await method.createCredential({ challenge })
    const result = await route(new Request(url, { headers: { authorization } }))
    return { result, submit: f.a.submit }
  }

  it.each([
    ['failed VM execution', { result: { result: true }, transaction: { ret: [{ ret: 'FAILED' }] }, constant_result: [''] }],
    ['Energy exception', { result: { code: 'OTHER_ERROR', message: 'class org.tron.core.vm.program.Program$OutOfEnergyException' } }],
    ['hex-encoded Energy shortage', { result: { code: 'OTHER_ERROR', message: stringToHex('Not enough energy for operation').slice(2) } }],
  ] as const)('returns 402 without broadcasting on %s', async (_label, response) => {
    const { result, submit } = await relay('permit2', response)
    expect(submit).not.toHaveBeenCalled()
    if (result.status !== 402) throw new Error('Expected rejection')
    expect(result.challenge.status).toBe(402)
    expect(result.challenge.headers.has('Payment-Receipt')).toBe(false)
    expect(await result.challenge.json()).toMatchObject({ type: 'https://paymentauth.org/problems/verification-failed', status: 402 })
  })

  it.each([
    ['permit2', {}],
    ['authorization', { constant_result: [] }],
  ] as const)('allows a successful %s simulation without output', async (type, output) => {
    const { result, submit } = await relay(type, { result: { result: true }, ...output })
    expect(result.status).toBe(200)
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it('still requires output for token balance reads', async () => {
    const { transport } = simulationTransport({ result: { result: true } })
    await expect(createChargeAdapter(transport).tokenState(token, account.address)).rejects.toThrow(/no output/)
  })

  it('keeps unrelated node errors distinct from failed transfer execution', async () => {
    const { result, submit } = await relay('authorization', { result: { code: 'OTHER_ERROR', message: 'Node unavailable' } })
    expect(submit).not.toHaveBeenCalled()
    if (result.status !== 402) throw new Error('Expected an error response')
    expect(result.challenge.status).toBe(500)
  })

  it('rejects a failed transfer before checking the balance or signing', async () => {
    const { transport, request, sign } = simulationTransport({ result: { result: true }, transaction: { ret: [{ ret: 'FAILED' }] } })
    await expect(createChargeAdapter(transport).createTransaction!(challenge().request, false)).rejects.toBeInstanceOf(Errors.VerificationFailedError)
    expect(request).toHaveBeenCalledTimes(1)
    expect(sign).not.toHaveBeenCalled()
  })
})

describe('signed transaction submission outcomes', () => {
  it('accepts false transfer output while enforcing balance, Energy and VM execution', async () => {
    const word = (n: bigint) => n.toString(16).padStart(64, '0')
    const data = encodeFunctionData({ abi: parseAbi(['function transfer(address,uint256)']), functionName: 'transfer', args: [recipient, 100n] })
    let balance = 100n
    let status = 'SUCCESS'
    const wallet = {
      defaultAddress: {},
      fullNode: { request: async (_path: string, body: { data: string }) => body.data === data.slice(2)
        ? { result: { result: true }, energy_used: 10, constant_result: [word(0n)], transaction: { ret: [{ contractRet: status }] } }
        : { result: { result: true }, constant_result: [word(balance)] } },
      trx: { getChainParameters: async () => [{ key: 'getEnergyFee', value: 2 }] },
    } as unknown as TronWeb
    const transport = createTronWebTransport(wallet, { chainId })
    const check = (limit = 20) => transport.checkTransfer!(token, data, account.address, limit)
    await expect(check()).resolves.toBeUndefined()
    await expect(check(19)).rejects.toThrow(/fee_limit/)
    balance = 99n
    await expect(check()).rejects.toThrow(/Insufficient token balance/)
    status = 'OUT_OF_ENERGY'
    await expect(check()).rejects.toThrow(/ran out of Energy/)
  })
  it('discards node credentials in read, construction and submission failures', async () => {
    const secret = 'dummy-node-credential'
    const failure = Object.assign(new Error(secret), { status: 500, config: { headers: { 'TRON-PRO-API-KEY': secret } } })
    const fail = async () => { throw failure }
    const wallet = {
      defaultAddress: { base58: P.toBase58Address(account.address) },
      trx: { getBlockByNumber: fail, sign: async () => ({ txID: hash.slice(2) }), sendRawTransaction: fail },
      transactionBuilder: { triggerSmartContract: vi.fn(fail) },
      fullNode: { request: fail },
    }
    const transport = createTronWebTransport(wallet as unknown as TronWeb, { chainId })
    const sanitized = async (call: Promise<unknown>) => {
      const error = await call.catch(error => error)
      expect(error).toBeInstanceOf(Error)
      expect(inspect(error, { depth: Infinity })).not.toContain(secret)
      expect(JSON.stringify(error)).not.toContain(secret)
      return error
    }
    expect(await sanitized(transport.checkNetwork!())).toMatchObject({ message: expect.stringContaining('HTTP 500') })
    await sanitized(transport.call(token, '0x00'))
    await sanitized(transport.signTransaction(token, '0x00'))
    expect(await sanitized(transport.send(token, '0x00'))).toBeInstanceOf(TransactionNotSubmittedError)
    Object.assign(wallet.transactionBuilder, { triggerSmartContract: async () => ({ result: { result: true }, transaction: {} }) })
    expect(await sanitized(transport.send(token, '0x00'))).toMatchObject({ hash, status: 503 })
  })

  it.each(['timeout', 'duplicate', 'rejected'] as const)('classifies a %s broadcast and retains its known hash when uncertain', async outcome => {
    const sendRawTransaction = outcome === 'timeout'
      ? vi.fn(async () => { throw new Error('RPC timeout') })
      : vi.fn(async () => ({ result: false, code: outcome === 'duplicate' ? 'DUP_TRANSACTION_ERROR' : 'SIGERROR' }))
    const wallet = { defaultAddress: { base58: P.toBase58Address(account.address) }, trx: { sendRawTransaction } } as unknown as TronWeb
    const t = createTronWebTransport(wallet, { chainId })
    const raw_data = { ref_block_bytes: '1234', ref_block_hash: '11'.repeat(8), expiration: 100, timestamp: 1, fee_limit: 10,
      contract: [{ type: 'TriggerSmartContract', parameter: { type_url: 'type.googleapis.com/protocol.TriggerSmartContract',
        value: { owner_address: `41${account.address.slice(2)}`, contract_address: `41${token.slice(2)}`, data: 'a9059cbb' } } }] }
    const proto = utils.transaction.txJsonToPb({ raw_data })
    const txID = utils.transaction.txPbToTxID(proto).replace(/^0x/, '')
    const envelope = await encodeSignedTransaction({ visible: false, raw_data, raw_data_hex: utils.transaction.txPbToRawDataHex(proto), txID, signature: ['11'.repeat(65)] } as Types.SignedTransaction)
    const result = t.broadcast(envelope)
    if (outcome === 'rejected') await expect(result).rejects.toBeInstanceOf(TransactionNotSubmittedError)
    else await expect(result).rejects.toMatchObject({ status: 503, hash: `0x${txID}` })

  })
  it('retains an inspected transaction hash when a custom broadcast transport throws an unclassified error', async () => {
    const data = encodeFunctionData({ abi: parseAbi(['function transfer(address,uint256)']), functionName: 'transfer', args: [recipient, 100n] })
    const t = { chainId, inspectTransaction: async () => ({ hash, from: account.address, to: token, data }),
      broadcast: async () => { throw new Error('RPC disconnected') } } as unknown as TronTransport
    await expect(createChargeAdapter(t).submit(challenge(), transaction, account.address)).rejects.toMatchObject({ status: 503, hash })
  })
})

describe('HTTP payment credentials and delivery', () => {
  const url = 'https://api.test/paid'
  function setup(requiresAuth = false) {
    const f = fixture()
    const payment = Mppx.create({ secretKey: '0123456789abcdef0123456789abcdef', requiresAuth, methods: [f.method] })
    const terms = { amount: '100', externalId: 'article-1' }
    const paid = payment.charge({ ...terms, description: 'Paid article' })
    const wallet = client(f.a)
    async function issue() {
      const initial = await paid(new Request(url))
      if (initial.status !== 402) throw new Error('Expected challenge')
      const challenge = Challenge.fromResponse(initial.challenge, { methods: [wallet] })
      return { challenge, credential: await wallet.createCredential({ challenge }) }
    }
    const submit = (headers: HeadersInit) => paid(new Request(url, { headers }))
    return { ...f, payment, paid, terms, wallet, issue, submit }
  }

  async function checkProblem(result: Awaited<ReturnType<ReturnType<typeof setup>['paid']>>, type: string) {
    if (result.status !== 402) throw new Error('Expected rejection')
    expect(result.challenge.status).toBe(402)
    expect(result.challenge.headers.has('Payment-Receipt')).toBe(false)
    expect(await result.challenge.json()).toMatchObject({ status: 402, type: 'https://paymentauth.org/problems/' + type })
    return Challenge.fromResponse(result.challenge)
  }

  it.each([true, false])('enforces unpadded base64url with requiresAuth=%s', async requiresAuth => {
    const f = setup(requiresAuth)
    const { credential, challenge } = await f.issue()
    const field = requiresAuth ? 'Payment-Authorization' : 'Authorization'
    const raw = Buffer.from(credential.slice(8), 'base64url').toString()
    // Add a display-only description so standard Base64 includes a slash.
    const parsed = JSON.parse(raw)
    parsed.challenge.description = '??????'
    const json = JSON.stringify(parsed)
    const standard = Buffer.from(json).toString('base64').replace(/=+$/, '')
    expect(standard).toContain('/')
    const padded = Buffer.from(raw + (raw.length % 3 === 0 ? ' ' : '')).toString('base64').replaceAll('+', '-').replaceAll('/', '_')
    expect(padded).toMatch(/=$/)
    for (const value of [standard, padded, 'not!base64', 'e30']) {
      const header = 'Payment ' + value
      const fresh = await checkProblem(await f.submit({ [field]: header }), 'malformed-credential')
      expect(fresh.id).not.toBe(challenge.id)
      await expect(f.payment.verifyCredential(header)).rejects.toBeInstanceOf(Errors.MalformedCredentialError)
      expect(() => f.payment.transport.getCredential(new Request(url, { headers: { [field]: header } }))).toThrow(Errors.MalformedCredentialError)
    }
    expect(f.a.submit).not.toHaveBeenCalled()
    expect((await f.submit({ [field]: credential.replace('Payment ', 'Payment  ') })).status).toBe(200)
  })

  it('distinguishes malformed envelopes, invalid method fields and unadvertised types', async () => {
    const f = setup()
    const { challenge } = await f.issue()
    for (const payload of [null, [], undefined, 'wrong', {}, { type: 'cheque' }, { type: 'hash', hash }]) {
      const Authorization = Credential.serialize({ challenge, payload })
      const type = payload && typeof payload === 'object' && !Array.isArray(payload) ? 'invalid-payload' : 'malformed-credential'
      await checkProblem(await f.submit({ Authorization }), type)
    }
    expect(f.a.simulate).not.toHaveBeenCalled()
    expect(f.a.submit).not.toHaveBeenCalled()
  })

  it('rejects a non-Permit2 split payment before transaction inspection', async () => {
    const f = fixture('permit2')
    const types = ['permit2', 'transaction'] as const
    const method = serverCharge({ ...f.parameters, credentialTypes: types })
    const route = Mppx.create({ methods: [method], secretKey: 'a'.repeat(32) }).charge({
      amount: '100', methodDetails: { chainId, credentialTypes: [...types], permit2Address: permit2, spender: recipient, splits: [{ recipient, amount: '20' }] },
    })
    const initial = await route(new Request(url))
    if (initial.status !== 402) throw new Error('Expected challenge')
    const Authorization = Credential.serialize({ challenge: Challenge.fromResponse(initial.challenge), payload: transaction, source })
    await checkProblem(await route(new Request(url, { headers: { Authorization } })), 'invalid-payload')
    expect(f.a.simulate).not.toHaveBeenCalled()
    expect(f.a.submit).not.toHaveBeenCalled()
  })

  it.each([
    [99n, 'payment-insufficient'], [101n, 'verification-failed'],
  ] as const)('classifies a signed transaction amount of %s', async (amount, problem) => {
    const f = setup()
    const { credential } = await f.issue()
    const data = encodeFunctionData({ abi: parseAbi(['function transfer(address,uint256)']), functionName: 'transfer', args: [recipient, amount] })
    const transport = { chainId, inspectTransaction: async () => ({ hash, from: account.address, to: token, data }) } as unknown as TronTransport
    f.a.simulate.mockImplementation(createChargeAdapter(transport).simulate)
    await checkProblem(await f.submit({ Authorization: credential }), problem)
    expect(f.a.submit).not.toHaveBeenCalled()
  })

  it.each(['payment-insufficient', 'payment-expired'] as const)('reports %s for a signed Permit2 payment', async problem => {
    const f = fixture('permit2')
    const route = Mppx.create({ methods: [f.method], secretKey: 'a'.repeat(32) }).charge({ amount: '100' })
    const initial = await route(new Request(url))
    if (initial.status !== 402) throw new Error('Expected challenge')
    const wallet = client(f.a)
    const challenge = Challenge.fromResponse(initial.challenge, { methods: [wallet] })
    const header = await wallet.createCredential({ challenge })
    const payload = C.Permit2PayloadSchema.parse(Credential.deserialize(header).payload)
    if (problem === 'payment-insufficient') payload.transferDetails[0]!.requestedAmount = '99'
    else payload.permit.deadline = '1'
    payload.signature = await f.a.signTypedData(C.permitTypedData({ ...challenge, request: C.RequestSchema.parse(challenge.request) }, payload))
    const Authorization = Credential.serialize({ challenge, payload: C.wirePayload(payload), source })
    await checkProblem(await route(new Request(url, { headers: { Authorization } })), problem)
    expect(f.a.simulate).not.toHaveBeenCalled()
    expect(f.a.submit).not.toHaveBeenCalled()
  })

  it.each([true, false])('keeps live challenges through rotation and signs retries with only the current key (requiresAuth=%s)', async requiresAuth => {
    const f = setup(requiresAuth)
    const { credential, challenge } = await f.issue()
    const previous = '0123456789abcdef0123456789abcdef', current = 'c'.repeat(32)
    const method = serverCharge(f.parameters)
    const rotated = Mppx.create({ methods: [method], requiresAuth, secretKey: [current, 'b'.repeat(32), previous] })
    const headers = { [requiresAuth ? 'Payment-Authorization' : 'Authorization']: credential }
    const request = new Request(url, { headers })
    const capturedRequest = await rotated.transport.captureRequest!(request)
    await rotated.validateCredential(credential, { capturedRequest, request: f.terms })
    const paid = rotated.tron.charge(f.terms)
    const initial = await paid(new Request(url))
    if (initial.status !== 402) throw new Error('Expected challenge')
    expect(Challenge.verify(Challenge.fromResponse(initial.challenge), { secretKey: current })).toBe(true)
    const success = vi.fn()
    rotated.onPaymentSuccess(success)
    const accepted = await rotated.compose([method, f.terms])(request)
    if (accepted.status !== 200) throw new Error('Expected settlement')
    expect(Receipt.fromResponse(accepted.withReceipt(new Response()))).toMatchObject({ challengeId: challenge.id })
    expect(success).toHaveBeenCalledTimes(1)
    const issued = vi.fn()
    rotated.onChallengeCreated(issued)
    const retry = await checkProblem(await paid(request), 'verification-failed')
    expect(issued).toHaveBeenCalledWith(expect.objectContaining({ challenge: expect.objectContaining({ id: retry.id }) }))
    expect(Challenge.verify(retry, { secretKey: current })).toBe(true)
    expect(Challenge.verify(retry, { secretKey: previous })).toBe(false)
    const retired = Mppx.create({ methods: [method], requiresAuth, secretKey: current })
    await checkProblem(await retired.charge(f.terms)(request), 'invalid-challenge')
    expect(f.a.submit).toHaveBeenCalledTimes(1)
  })

  it('still enforces expiry and binding when accepting a previous secret', async () => {
    vi.useFakeTimers()
    const f = setup()
    const { credential, challenge } = await f.issue()
    const rotated = Mppx.create({ methods: [f.method], secretKey: ['a'.repeat(32), '0123456789abcdef0123456789abcdef'] })
    const route = rotated.charge(f.terms)
    const submit = (authorization: string) => route(new Request(url, { headers: { authorization } }))
    const altered = { ...challenge, request: { ...challenge.request, amount: '99' } }
    await checkProblem(await submit(Credential.serialize({ challenge: altered, payload: transaction, source })), 'invalid-challenge')
    vi.setSystemTime(Date.parse(challenge.expires!) + 1)
    await checkProblem(await submit(credential), 'payment-expired')
    expect(f.a.submit).not.toHaveBeenCalled()
  })

  it.each([true, false])('accepts only the selected field with requiresAuth=%s', async requiresAuth => {
    const f = setup(requiresAuth)
    const { challenge, credential } = await f.issue()
    expect(challenge.header).toBe(requiresAuth ? 'Payment-Authorization' : undefined)
    const wrong = await f.submit({ [requiresAuth ? 'Authorization' : 'Payment-Authorization']: credential })
    if (wrong.status !== 402) throw new Error('Expected rejection')
    expect(wrong.challenge.status).toBe(402)
    expect(wrong.challenge.headers.has('Payment-Receipt')).toBe(false)
    expect(Challenge.fromResponse(wrong.challenge).id).not.toBe(challenge.id)
    expect(f.a.submit).not.toHaveBeenCalled()
    const accepted = await f.submit(requiresAuth ? { Authorization: 'Bearer app', 'Payment-Authorization': credential } : { Authorization: credential })
    expect(accepted.status).toBe(200)
    expect(f.a.submit).toHaveBeenCalledTimes(1)
  })

  it.each(['Translated article', undefined])('ignores only the display description (%s)', async description => {
    const f = setup()
    const { challenge, credential } = await f.issue()
    const changed = { ...challenge, description }
    expect(await f.wallet.createCredential({ challenge: changed })).toBe(credential)
    expect(f.a.createTransaction).toHaveBeenCalledTimes(1)
    const echo = (c: Challenge.Challenge) => Credential.serialize({ ...Credential.deserialize(credential), challenge: c })
    const altered = { ...changed, request: { ...changed.request, amount: '99' } }
    expect((await f.submit({ Authorization: echo(altered) })).status).toBe(402)
    expect(f.a.submit).not.toHaveBeenCalled()
    expect((await f.submit({ Authorization: echo(changed) })).status).toBe(200)
    expect(f.a.submit).toHaveBeenCalledTimes(1)
  })

  it.each(['fetch', 'prepareRequest'] as const)('strips arbitrary authentication headers only across origins in %s', async operation => {
    const f = setup()
    const seen: Request[] = []
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init)
      seen.push(request)
      expect(request.redirect).toBe('manual')
      if (seen.length === 1) return new Response(null, { status: 307, headers: { location: '/same' } })
      if (seen.length === 2) return Response.redirect('https://other.test/resource', 307)
      if (seen.length === 3) return Response.redirect(url, 307)
      return new Response('ok')
    }
    const http = ClientMppx.create({ methods: [f.wallet], polyfill: false, fetch })
    const headers = { authorization: 'Bearer app', cookie: 'id=value', 'x-api-key': 'secret', 'x-custom-auth': 'another', accept: 'text/plain' }
    await http[operation](new Request(url, { method: 'POST', body: 'body', headers }))
    expect(seen).toHaveLength(4)
    for (const [index, request] of seen.entries()) {
      expect(request.headers.get('accept')).toBe('text/plain')
      for (const name of ['authorization', 'cookie', 'x-api-key', 'x-custom-auth']) expect(request.headers.has(name)).toBe(index < 2)
      expect(await request.text()).toBe('body')
    }
  })

  it('keeps stripped headers out of a prepared payment retry and preserves payment events', async () => {
    const f = setup()
    const destination = 'https://other.test/paid'
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init)
      if (request.url === url) return Response.redirect(destination, 307)
      expect(request.headers.has('x-access-token')).toBe(false)
      const result = await f.paid(request)
      return result.status === 402 ? result.challenge : result.withReceipt(new Response('paid'))
    }
    const http = ClientMppx.create({ methods: [f.wallet], polyfill: false, fetch })
    const created = vi.fn()
    http.onCredentialCreated(created)
    const prepared = await http.prepareRequest(url, { headers: { 'x-access-token': 'secret', Authorization: 'Bearer app' } }, { requirePayment: true })
    expect(prepared.request.headers.has('x-access-token')).toBe(false)
    expect(prepared.redirects).toHaveLength(1)
    expect((await prepared.payment.pay()).status).toBe(200)
    expect(created).toHaveBeenCalledTimes(1)
    expect(f.a.submit).toHaveBeenCalledTimes(1)
  })

  it('applies redirect protection to the global polyfill and restores the previous fetch', async () => {
    const original = globalThis.fetch
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init)
      if (request.url === url) return Response.redirect('https://other.test/paid', 303)
      expect(request.method).toBe('GET')
      expect(request.headers.has('x-api-key')).toBe(false)
      expect(request.headers.has('content-type')).toBe(false)
      return new Response('safe')
    }
    try {
      ClientMppx.create({ methods: [setup().wallet], fetch })
      const response = await globalThis.fetch(url, { method: 'POST', headers: { 'x-api-key': 'secret' }, body: 'text' })
      expect(await response.text()).toBe('safe')
    } finally { ClientMppx.restore() }
    expect(globalThis.fetch).toBe(original)
  })

  it('keeps application auth on the automatic payment retry', async () => {
    const f = setup(true)
    const http = ClientMppx.create({ methods: [f.wallet], polyfill: false, fetch: async (input, init) => {
      const request = new Request(input, init)
      expect(request.headers.get('Authorization')).toBe('Bearer app')
      const result = await f.paid(request)
      return result.status === 402 ? result.challenge : result.withReceipt(new Response('paid'))
    } })
    const response = await http.fetch(url, { headers: { Authorization: 'Bearer app' } })
    expect(response.status).toBe(200)
    expect(Receipt.fromResponse(response).status).toBe('success')
    expect(f.a.submit).toHaveBeenCalledTimes(1)
  })

  it.each(['X-Payment', 'Authorization'])('refuses an advertised %s before callbacks, signing or retrying', async field => {
    const f = setup(true)
    const initial = await f.paid(new Request(url))
    if (initial.status !== 402) throw new Error('Expected challenge')
    const headers = initial.challenge.headers
    headers.set('WWW-Authenticate', headers.get('WWW-Authenticate')!.replace('Payment-Authorization', field))
    const fetch = vi.fn(async () => initial.challenge)
    const onChallenge = vi.fn(async () => undefined)
    const http = ClientMppx.create({ methods: [f.wallet], polyfill: false, fetch, onChallenge })
    await expect(http.fetch(url)).rejects.toThrow()
    expect(onChallenge).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(f.a.createTransaction).not.toHaveBeenCalled()
  })

  it('skips invalid offers but accepts a default offer containing header-like display text', async () => {
    const f = setup()
    const initial = await f.paid(new Request(url))
    if (initial.status !== 402) throw new Error('Expected challenge')
    const challenge = Challenge.fromResponse(initial.challenge)
    initial.challenge.headers.set('WWW-Authenticate', [
      Challenge.serialize({ ...challenge, id: 'bad', header: 'X-Payment' }),
      Challenge.serialize({ ...challenge, description: 'foo, header="X-Payment", Payment bar' }),
    ].join(', '))
    const http = ClientMppx.create({ methods: [f.wallet], polyfill: false })
    const selected = await http.preparePayment(initial.challenge)
    expect(selected.challenge.id).toBe(challenge.id)
    expect(selected.challenges).toHaveLength(1)
    await expect(f.wallet.createCredential({ challenge: { ...challenge, method: 'tron', intent: 'charge',
      request: C.RequestSchema.parse(challenge.request), header: 'X-Payment' } })).rejects.toThrow(/header/)
    expect(f.a.createTransaction).not.toHaveBeenCalled()
  })

  it.each(['Authorization', 'Payment-Authorization', 'both'])('rejects duplicate payments in %s before settlement', async field => {
    const f = setup(field === 'Payment-Authorization')
    const first = await f.issue()
    const initial = await f.paid(new Request(url))
    if (initial.status !== 402) throw new Error('Expected challenge')
    const second = Credential.serialize({ ...Credential.deserialize(first.credential), challenge: Challenge.fromResponse(initial.challenge) })
    const headers = new Headers()
    headers.append(field === 'both' ? 'Authorization' : field, first.credential)
    headers.append(field === 'both' ? 'Payment-Authorization' : field, second.replace('Payment ', 'payment '))
    const result = await f.submit(headers)
    if (result.status !== 402) throw new Error('Expected rejection')
    expect(result.challenge.status).toBe(400)
    expect(result.challenge.headers.has('Payment-Receipt')).toBe(false)
    expect(result.challenge.headers.has('WWW-Authenticate')).toBe(false)
    expect(f.a.simulate).not.toHaveBeenCalled()
    expect(f.a.submit).not.toHaveBeenCalled()
    expect((await f.submit({ [first.challenge.header ?? 'Authorization']: first.credential })).status).toBe(200)
  })

  it.each([200, 403, 500])('sends a Node receipt according to the final HTTP status %i', async status => {
    const f = setup()
    const { credential } = await f.issue()
    const req = new IncomingMessage(new Socket())
    req.method = 'GET'
    req.url = '/paid'
    req.rawHeaders = ['Host', 'api.test', 'Authorization', credential]
    const res = new ServerResponse(req)
    const result = await Mppx.toNodeListener(f.paid, { protocol: 'https:' })(req, res)
    expect(result.status).toBe(200)
    expect(f.a.submit).toHaveBeenCalledTimes(1)
    if (status === 403) res.writeHead(status, 'Forbidden', { 'X-Test': 'ok' })
    else res.statusCode = status
    res.end()
    expect(res.hasHeader('Payment-Receipt')).toBe(status === 200)
    expect(res.hasHeader('WWW-Authenticate')).toBe(false)
    if (status === 403) expect(res.getHeader('X-Test')).toBe('ok')
  })

  it('validates without consuming the credential and omits receipts on a Fetch error', async () => {
    const f = setup()
    const { credential, challenge } = await f.issue()
    const request = new Request(url, { headers: { Authorization: credential } })
    const capturedRequest = await f.payment.transport.captureRequest!(request)
    const validation = await f.payment.validateCredential(credential, { capturedRequest, request: f.terms })
    expect(validation.request.externalId).toBe(f.terms.externalId)
    expect(f.a.submit).not.toHaveBeenCalled()
    expect(await f.store.get(journalKey(challenge.id))).toBeNull()
    const result = await f.paid(request)
    if (result.status !== 200) throw new Error('Expected settlement')
    expect(f.a.submit).toHaveBeenCalledTimes(1)
    const denied = result.withReceipt(new Response(null, { status: 403 }))
    expect(denied.status).toBe(403)
    expect(denied.headers.has('Payment-Receipt')).toBe(false)
  })
})

describe('charge HTTP error responses', () => {
  async function httpFixture() {
    const f = fixture('hash')
    const server = Mppx.create({ secretKey: '0123456789abcdef0123456789abcdef', methods: [f.method] })
    const route = server.charge({ amount: '100' })
    const initial = await route(new Request('https://api.test/paid'))
    if (initial.status !== 402) throw new Error('Expected challenge')
    const c = Challenge.fromResponse(initial.challenge)
    const makeRequest = (payload: unknown) => new Request('https://api.test/paid', { headers: { Authorization: Credential.serialize(Credential.from({ challenge: c, payload })) } })
    return { ...f, route, c, makeRequest }
  }
  it('returns 402 invalid-payload with a fresh challenge and no receipt', async () => {
    const f = await httpFixture()
    const result = await f.route(f.makeRequest({ type: 'hash', hash: 'invalid' }))
    if (result.status !== 402) throw new Error('Expected rejection')
    expect(result.challenge.status).toBe(402)
    expect(result.challenge.headers.get('Content-Type')).toContain('application/problem+json')
    expect(result.challenge.headers.has('Payment-Receipt')).toBe(false)
    expect(Challenge.fromResponse(result.challenge).id).not.toBe(f.c.id)
    expect(await result.challenge.json()).toMatchObject({ type: 'https://paymentauth.org/problems/invalid-payload', status: 402 })
    expect(f.a.submit).not.toHaveBeenCalled()
  })
  it('returns 402 verification-failed for a reverted hash payment without consuming its challenge', async () => {
    const f = await httpFixture()
    f.a.verify.mockRejectedValueOnce(new TransactionRevertedError())
    const result = await f.route(f.makeRequest({ type: 'hash', hash }))
    if (result.status !== 402) throw new Error('Expected rejection')
    expect(result.challenge.status).toBe(402)
    expect(result.challenge.headers.has('Payment-Receipt')).toBe(false)
    expect(await result.challenge.json()).toMatchObject({ type: 'https://paymentauth.org/problems/verification-failed', status: 402 })
    expect(await f.store.get(journalKey(f.c.id))).toBeNull()
  })
  it('returns 402 verification-failed and a fresh challenge on replay without granting access twice', async () => {
    const f = await httpFixture()
    const accepted = await f.route(f.makeRequest({ type: 'hash', hash }))
    if (accepted.status !== 200) throw new Error('Expected success')
    expect(Receipt.fromResponse(accepted.withReceipt(new Response('paid')))).toMatchObject({ reference: hash.slice(2) })
    const replay = await f.route(f.makeRequest({ type: 'hash', hash }))
    if (replay.status !== 402) throw new Error('Expected rejection')
    expect(replay.challenge.status).toBe(402)
    expect(replay.challenge.headers.has('Payment-Receipt')).toBe(false)
    expect(Challenge.fromResponse(replay.challenge).id).not.toBe(f.c.id)
    expect(await replay.challenge.json()).toMatchObject({ type: 'https://paymentauth.org/problems/verification-failed', status: 402 })
  })
  it('recovers the same submitted credential over HTTP after a confirmation timeout', async () => {
    const f = fixture()
    f.a.verify.mockRejectedValueOnce(new TransactionOutcomeUnknownError(hash))
    const server = Mppx.create({ secretKey: '0123456789abcdef0123456789abcdef', methods: [f.method] })
    const route = server.charge({ amount: '100' })
    const initial = await route(new Request('https://api.test/paid'))
    if (initial.status !== 402) throw new Error('Expected challenge')
    const c = Challenge.fromResponse(initial.challenge)
    const header = Credential.serialize(Credential.from({ challenge: c, payload: transaction, source }))
    const makeRequest = () => new Request('https://api.test/paid', { headers: { Authorization: header } })
    const uncertain = await route(makeRequest())
    if (uncertain.status !== 402) throw new Error('Expected unresolved submission')
    expect(uncertain.challenge.status).toBe(503)
    expect(uncertain.challenge.headers.has('Payment-Receipt')).toBe(false)
    const recovered = await route(makeRequest())
    if (recovered.status !== 200) throw new Error('Expected successful recovery')
    expect(Receipt.fromResponse(recovered.withReceipt(new Response('paid')))).toMatchObject({ reference: hash.slice(2), challengeId: c.id })
    expect(f.a.submit).toHaveBeenCalledTimes(1)
  })
})
