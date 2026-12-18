import { encodeAbiParameters, encodeFunctionData, keccak256, toBytes, type Address, type Hex } from 'viem'
import { Errors } from 'mppx'
import * as C from '../protocol/Charge.js'
import * as P from '../protocol/Primitives.js'
import { tokenAbi, permit2Abi, verifyTransfers } from './Token.js'
import { createContractSignatureVerifier, waitForReceipt, type TronTransport, type ConfirmationOptions } from './Transport.js'
import { TransactionNotSubmittedError, TransactionOutcomeUnknownError, TransactionRevertedError } from '../protocol/Errors.js'

function signatureParts(signature: Hex) {
  return [Number.parseInt(signature.slice(130), 16), `0x${signature.slice(2, 66)}`, `0x${signature.slice(66, 130)}`] as const
}
function permitCall(payload: C.Permit2Payload, payer: Address): Hex {
  const batch = payload.permit.permitted.length > 1
  // Solidity overloads share the same name; the draft calls the batch overload permitBatchWitnessTransferFrom.
  const witness = keccak256(encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }],
    [keccak256(toBytes('PaymentWitness(bytes32 challengeHash,string externalId)')), payload.witness.challengeHash, keccak256(toBytes(payload.witness.externalId))],
  ))
  return encodeFunctionData({ abi: permit2Abi, functionName: 'permitWitnessTransferFrom', args: batch
    ? [{ ...payload.permit, nonce: BigInt(payload.permit.nonce), deadline: BigInt(payload.permit.deadline), permitted: payload.permit.permitted.map(p => ({ ...p, amount: BigInt(p.amount) })) }, payload.transferDetails.map(d => ({ ...d, requestedAmount: BigInt(d.requestedAmount) })), payer, witness, P.paymentWitnessTypeString, payload.signature]
    : [{ permitted: { token: payload.permit.permitted[0]!.token, amount: BigInt(payload.permit.permitted[0]!.amount) }, nonce: BigInt(payload.permit.nonce), deadline: BigInt(payload.permit.deadline) }, { to: payload.transferDetails[0]!.to, requestedAmount: BigInt(payload.transferDetails[0]!.requestedAmount) }, payer, witness, P.paymentWitnessTypeString, payload.signature] })
}

export function createChargeAdapter(transport: TronTransport, options: ConfirmationOptions = {}): C.Adapter {
  const callFor = (challenge: C.Challenge, payload: C.Payload, payer: Address) => {
    if (payload.type === 'permit2') return { to: challenge.request.methodDetails.permit2Address!, data: permitCall(payload, payer) }
    if (payload.type === 'authorization') return { to: challenge.request.currency, data: encodeFunctionData({ abi: tokenAbi, functionName: 'transferWithAuthorization',
      args: [payload.from, payload.to, BigInt(payload.value), BigInt(payload.validAfter), BigInt(payload.validBefore), payload.nonce, ...signatureParts(payload.signature)] }) }
    throw new Error('Credential has no relayed contract call.')
  }
  const inspect = async (request: C.Request, envelope: string, payer: Address) => {
    const tx = await transport.inspectTransaction(envelope, payer)
    const expectedData = encodeFunctionData({ abi: tokenAbi, functionName: 'transfer', args: [request.recipient, BigInt(request.amount)] })
    // Only the final uint256 may differ for a short payment. Keep the exact
    // selector, padded recipient and length checks (including trailing bytes).
    const data = tx.data.toLowerCase()
    if (P.isSameAddress(tx.to, request.currency) && data.length === expectedData.length &&
        data.slice(0, -64) === expectedData.slice(0, -64) && /^[0-9a-f]{64}$/.test(data.slice(-64))) {
      const amount = BigInt(`0x${data.slice(-64)}`)
      if (amount < BigInt(request.amount)) throw new Errors.PaymentInsufficientError()
      if (amount === BigInt(request.amount)) return tx
    }
    throw new Errors.VerificationFailedError({ reason: 'Signed transaction token, recipient or amount mismatch.' })
  }
  return {
    chainId: transport.chainId, ...(transport.payer ? { payer: transport.payer, relayer: transport.payer } : {}),
    ...(transport.canPayFees ? { canPayFees: transport.canPayFees } : {}),
    ...(transport.checkNetwork ? { checkNetwork: transport.checkNetwork } : {}),
    canRelay: Boolean(transport.payer),
    async checkConfiguration(token, authorization) {
      await transport.checkNetwork?.()
      await transport.checkToken?.(token, authorization ? 'transfer' : false)
    },
    ...(transport.checkSigner ? { checkSigner: transport.checkSigner } : {}),
    async prepare(challenge, payload, payer) {
      const call = payload.type === 'transaction' ? undefined : callFor(challenge, payload, payer)
      const envelope = payload.type === 'transaction' ? payload.signature : await transport.signTransaction(call!.to, call!.data)
      const tx = payload.type === 'transaction' ? await inspect(challenge.request, envelope, payer) : await transport.inspectTransaction(envelope, P.normalizeAddress(transport.payer!))
      if (call && (!P.isSameAddress(tx.to, call.to) || tx.data.toLowerCase() !== call.data.toLowerCase())) throw new Error('Relayer transaction differs from the authorized payment.')
      return { hash: tx.hash, broadcast: () => transport.broadcast(envelope) }
    },
    ...(transport.signTypedData ? { signTypedData: transport.signTypedData } : {}),
    contractSignature: createContractSignatureVerifier(transport),
    async transactionPayer(envelope) { return (await transport.inspectTransaction(envelope)).from },
    async tokenState(token, owner, spender) {
      const balance = await transport.call(token, encodeFunctionData({ abi: tokenAbi, functionName: 'balanceOf', args: [owner] }))
      const allowance = spender ? await transport.call(token, encodeFunctionData({ abi: tokenAbi, functionName: 'allowance', args: [owner, spender] })) : '0x' as Hex
      return { balance: BigInt(balance), allowance: spender ? BigInt(allowance) : 0n }
    },
    async nonceUsed(permit2, owner, nonce) {
      const bitmap = BigInt(await transport.call(permit2, encodeFunctionData({ abi: permit2Abi, functionName: 'nonceBitmap', args: [owner, nonce >> 8n] })))
      return (bitmap & (1n << (nonce & 255n))) !== 0n
    },
    async simulate(challenge, payload, payer) {
      if (payload.type === 'transaction') {
        const tx = await inspect(challenge.request, payload.signature, payer)
        if (challenge.expires && tx.expiration !== undefined && tx.expiration > Date.parse(challenge.expires)) throw new Errors.VerificationFailedError({ reason: 'Transaction outlives the challenge.' })
        await transport.checkReferenceBlock?.(payload.signature)
        if (transport.checkTransfer && tx.feeLimit !== undefined) await transport.checkTransfer(tx.to, tx.data, payer, tx.feeLimit)
        else await transport.call(tx.to, tx.data, payer)
        return
      }
      const call = callFor(challenge, payload, payer)
      if (!transport.payer) throw new Error('Relayer account required.')
      if (payload.type === 'permit2' && !P.isSameAddress(transport.payer, challenge.request.methodDetails.spender!)) throw new Error('Permit spender must match submitting account.')
      const relayer = P.normalizeAddress(transport.payer)
      if (transport.simulateCall) await transport.simulateCall(call.to, call.data, relayer)
      else await transport.call(call.to, call.data, relayer)
    },
    async submit(challenge, payload, payer) {
      if (payload.type === 'transaction') {
        const tx = await inspect(challenge.request, payload.signature, payer)
        try {
          const hash = await transport.broadcast(payload.signature)
          if (hash !== tx.hash) throw new Error('Broadcast hash mismatch.')
          return hash
        } catch (error) {
          if (error instanceof TransactionNotSubmittedError) throw error
          throw new TransactionOutcomeUnknownError(tx.hash, error)
        }
      }
      const call = callFor(challenge, payload, payer)
      return transport.send(call.to, call.data)
    },
    async verify(hash, request, payer) {
      const info = await waitForReceipt(transport, hash, options)
      try { verifyTransfers(info, request.currency, payer, C.transfers(request)) }
      catch { throw new Errors.VerificationFailedError({ reason: 'Receipt does not contain every expected token transfer.' }) }
      return { hash, ...(info.blockTimeStamp ? { timestamp: new Date(info.blockTimeStamp).toISOString() } : {}) }
    },
    async createTransaction(request, broadcast, expires) {
      const data = encodeFunctionData({ abi: tokenAbi, functionName: 'transfer', args: [request.recipient, BigInt(request.amount)] })
      if (!broadcast) return transport.signTransaction(request.currency, data, expires)
      const hash = await transport.send(request.currency, data)
      try { await waitForReceipt(transport, hash, options) }
      catch (error) {
        if (error instanceof TransactionRevertedError) throw error.hash === hash ? error : new TransactionRevertedError(hash)
        if (error instanceof TransactionOutcomeUnknownError && error.hash === hash) throw error
        throw new TransactionOutcomeUnknownError(hash, error)
      }
      return hash
    },
  }
}
