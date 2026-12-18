import { decodeFunctionData, encodeFunctionData, hexToString, parseAbi, type Address, type Hex } from 'viem'
import { tokenAbi } from './Token.js'
import { decodeSignedTransaction, encodeSignedTransaction } from './Transaction.js'
import type { TronWeb, Types } from 'tronweb'
import { Errors } from 'mppx'
import { ContractCallRevertedError, InvalidRequestError, TransactionRevertedError, TransactionNotSubmittedError, TransactionOutcomeUnknownError } from '../protocol/Errors.js'
import * as P from '../protocol/Primitives.js'

export type TransactionReceipt = { id?: string; blockNumber?: number; blockTimeStamp?: number; result?: string; receipt?: { result?: string }; log?: { address: string; topics: string[]; data: string }[] }
export type TronTransport = {
  chainId: number
  confirmedCall?: (to: Address, data: Hex) => Promise<Hex>
  canPayFees?: () => Promise<boolean>
  checkNetwork?: () => Promise<void>
  checkFunctions?: (address: Address, signatures: readonly string[]) => Promise<void>
  checkToken?: (address: Address, authorization: false | 'transfer' | 'receive') => Promise<void>
  checkTransfer?: (to: Address, data: Hex, from: Address, feeLimit: number) => Promise<void>
  checkReferenceBlock?: (envelope: string) => Promise<void>
  checkSigner?: (address: Address) => Promise<void>
  payer?: string
  signTypedData?: P.TypedSigner
  /** Preserve definite VM reverts as ContractCallRevertedError with revert bytes; RPC failures remain distinct. */
  call: (to: Address, data: Hex, from?: Address) => Promise<Hex>
  /** Check execution of a relayed charge without requiring contract return data. */
  simulateCall?: (to: Address, data: Hex, from: Address) => Promise<void>
  /** The built-in transport awaits onPrepared after signing and before broadcasting. */
  send: (to: Address, data: Hex, from?: Address, onPrepared?: (hash: Hex) => Promise<void>) => Promise<Hex>
  /** Validate envelope consistency and ECDSA ownership before returning it. */
  inspectTransaction: (envelope: string, payer?: Address) => Promise<{ hash: Hex; from: Address; to: Address; data: Hex; expiration?: number; feeLimit?: number }>
  signTransaction: (to: Address, data: Hex, expires?: string) => Promise<string>
  broadcast: (envelope: string) => Promise<Hex>
  info: (hash: Hex, solidified?: boolean) => Promise<TransactionReceipt>
  blockNumber: () => Promise<number>
}
export type ConfirmationOptions = { solidified?: boolean; minConfirmations?: number; timeoutMs?: number; pollIntervalMs?: number }

// TronWeb errors can retain request headers, signed bodies and nested Axios
// configuration. Never attach the original error to an SDK error or its cause.
async function nodeCall<T>(operation: string, call: () => T | Promise<T>): Promise<T> {
  try { return await call() }
  catch (error) {
    const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined
    const detail = typeof status === 'number' && Number.isInteger(status) && status >= 100 && status < 600 ? ` (HTTP ${status})` : ''
    throw new Error(`TRON ${operation} failed${detail}.`)
  }
}

/** Bind one transport to one node. chainId is trusted configuration, not a remote challenge value. */
export function createTronWebTransport(tronWeb: TronWeb, options: { chainId: number; feeLimit?: number }): TronTransport {
  const feeLimit = options.feeLimit ?? 100_000_000
  if (!Number.isSafeInteger(feeLimit) || feeLimit <= 0) throw new RangeError('feeLimit must be a positive safe integer in sun.')
  const payer = tronWeb.defaultAddress.base58 || undefined
  const owner = payer ? P.normalizeAddress(payer) : undefined
  const build = async (to: Address, data: Hex, from = owner) => {
    if (!from) throw new Error('A transaction account is required.')
    const built = await nodeCall('transaction construction', () => tronWeb.transactionBuilder.triggerSmartContract(P.toBase58Address(to), '',
      { input: data.slice(2), feeLimit }, [], P.toBase58Address(from)))
    if (!built.result?.result || !built.transaction) throw new Error('Transaction construction failed.')
    return built.transaction
  }
  const permissions = async (address: Address, signers: Address[], permissionId?: number) => {
    const account = await nodeCall('account lookup', () => tronWeb.trx.getAccount(P.toBase58Address(address)))
    if (!account.address || !P.isSameAddress(account.address, address)) throw new Errors.VerificationFailedError({ reason: 'Payer account is not activated.' })
    const ownerPermission = account.owner_permission ?? { id: 0, threshold: 1, keys: [{ address, weight: 1 }] }
    const active = account.active_permission ?? []
    const allowed = [ownerPermission, ...active].some(permission => {
      const id = permission.id ?? 0
      if (permissionId !== undefined && permissionId !== id) return false
      // TriggerSmartContract has contract type 31 (byte 3, bit 7).
      if (permission !== ownerPermission && (id < 2 || !(Number.parseInt(permission.operations?.slice(6, 8) ?? '', 16) & 128))) return false
      if (new Set(signers).size !== signers.length || !Number.isSafeInteger(permission.threshold) || permission.threshold < 1) return false
      let weight = 0n
      for (const signer of signers) {
        const key = permission.keys.find(k => P.isSameAddress(signer, k.address))
        if (!key || !Number.isSafeInteger(key.weight) || key.weight < 1) return false
        weight += BigInt(key.weight)
      }
      return weight >= BigInt(permission.threshold)
    })
    if (!allowed) throw new Errors.VerificationFailedError({ reason: 'Signatures do not satisfy the current account permission.' })
  }
  async function executeConstantCall(to: Address, data: Hex, from = owner, solidified = false) {
    // TronWeb's builder throws on result.message and discards constant_result,
    // including Solidity custom-error data. Preserve the raw node response.
    const node = solidified ? tronWeb.solidityNode : tronWeb.fullNode
    const result = await nodeCall('contract query', () => node.request<{
      result?: { result?: boolean; code?: string; message?: string };
      energy_used?: number; constant_result?: string[]
      transaction?: { ret?: { ret?: string; contractRet?: string }[] }
    }>(solidified ? 'walletsolidity/triggerconstantcontract' : 'wallet/triggerconstantcontract', {
      owner_address: `41${(from ?? P.zeroAddress).slice(2)}`, contract_address: `41${to.slice(2)}`,
      data: data.slice(2), call_value: 0,
    }, 'post'))
    let message = result.result?.message ?? ''
    if (/^(?:[0-9a-fA-F]{2})+$/.test(message)) message = hexToString(`0x${message}`)
    const executions = result.transaction?.ret ?? []
    if (executions.some(r => r.contractRet === 'OUT_OF_ENERGY') || /out[ _]of[ _]energy|OutOfEnergyException|not enough energy/i.test(message)) {
      throw new Errors.VerificationFailedError({ reason: 'Contract simulation ran out of Energy.' })
    }
    if (result.result?.code === 'CONTRACT_EXE_ERROR' || /\brevert(?:ed)?\b/i.test(message) || executions.some(r => r.contractRet === 'REVERT')) {
      const output = result.constant_result?.[0] ?? ''
      throw new ContractCallRevertedError(/^(?:[0-9a-fA-F]{2})*$/.test(output) ? `0x${output}` : '0x')
    }
    // A successful RPC response can still report failed VM execution.
    if (executions.some(r => r.ret === 'FAILED')) {
      throw new Errors.VerificationFailedError({ reason: 'Contract simulation failed.' })
    }
    if (!result.result?.result || executions.some(r => r.contractRet && r.contractRet !== 'SUCCESS')) throw new Error('Contract simulation/read failed.')
    return result
  }
  async function constantCall(to: Address, data: Hex, from = owner, solidified = false): Promise<Hex> {
    const result = await executeConstantCall(to, data, from, solidified)
    const output = result.constant_result?.[0]
    if (output === undefined) throw new Error('Contract read returned no output.')
    return `0x${output}`
  }
  async function checkTransfer(to: Address, data: Hex, from: Address, limit: number) {
    // Some TRC-20s return false on success. Check VM execution, balance and Energy.
    const { energy_used: energy } = await executeConstantCall(to, data, from)
    const transfer = decodeFunctionData({ abi: tokenAbi, data })
    if (transfer.functionName !== 'transfer') throw new Error('Expected a token transfer.')
    const balanceData = encodeFunctionData({ abi: tokenAbi, functionName: 'balanceOf', args: [from] })
    const balance = await constantCall(to, balanceData, from)
    if (BigInt(balance) < transfer.args[1]) throw new Errors.VerificationFailedError({ reason: 'Insufficient token balance.' })
    const price = (await nodeCall('chain parameter lookup', () => tronWeb.trx.getChainParameters())).find(p => p.key === 'getEnergyFee')?.value
    if (!Number.isSafeInteger(energy) || energy! < 0 || !Number.isSafeInteger(price) || price! <= 0) throw new Errors.InternalPaymentError()
    if (BigInt(limit) < BigInt(energy!) * BigInt(price!)) throw new Errors.VerificationFailedError({ reason: 'Transaction fee_limit does not cover simulated Energy.' })
  }
  async function checkFunctions(address: Address, signatures: readonly string[]) {
    const contract = await nodeCall('contract lookup', () => tronWeb.trx.getContract(P.toBase58Address(address)))
    if (!contract.bytecode || !contract.contract_address || !P.isSameAddress(contract.contract_address, address)) throw new Error('Contract is not deployed at the configured address.')
    const entries: { name?: string; inputs?: { type: string }[] }[] = contract.abi?.entrys ?? []
    const deployed = new Set(entries.map(entry => `${entry.name}(${(entry.inputs ?? []).map(i => i.type).join(',')})`))
    if (signatures.some(signature => !deployed.has(signature))) throw new Error('Contract ABI does not advertise the configured payment functions.')
  }
  async function broadcastSigned(tx: Types.SignedTransaction, hash: Hex) {
    let result
    try { result = await nodeCall('broadcast', () => tronWeb.trx.sendRawTransaction(tx)) }
    catch (cause) { throw new TransactionOutcomeUnknownError(hash, cause) }
    if (!result.result) {
      if (result.code === 'DUP_TRANSACTION_ERROR') throw new TransactionOutcomeUnknownError(hash)
      throw new TransactionNotSubmittedError()
    }
    return hash
  }
  return {
    chainId: options.chainId, ...(payer ? { payer } : {}),
    async canPayFees() {
      if (!payer) return false
      const [balance, resources, prices] = await nodeCall('resource lookup', () => Promise.all([
        tronWeb.trx.getBalance(payer), tronWeb.trx.getAccountResources(payer), tronWeb.trx.getChainParameters(),
      ]))
      const price = (key: string) => {
        const value = prices.find(p => p.key === key)?.value
        if (!Number.isSafeInteger(value) || value! <= 0) throw new Error('Missing network resource price.')
        return BigInt(value!)
      }
      const available = (limit = 0, used = 0) => BigInt(Math.max(0, limit - used))
      const energyValue = available(resources.EnergyLimit, resources.EnergyUsed) * price('getEnergyFee')
      const bandwidth = available(resources.NetLimit, resources.NetUsed) + available(resources.freeNetLimit, resources.freeNetUsed)
      // Reserve room for a signed eleven-recipient batch and its transaction result.
      const bandwidthCost = (bandwidth >= 4096n ? 0n : 4096n - bandwidth) * price('getTransactionFee')
      return BigInt(balance) >= bandwidthCost + (energyValue < BigInt(feeLimit) ? BigInt(feeLimit) - energyValue : 0n)
    },
    async checkNetwork() {
      const genesis = await nodeCall('genesis lookup', () => tronWeb.trx.getBlockByNumber(0))
      if (!/^[0-9a-fA-F]{64}$/.test(genesis.blockID) || Number.parseInt(genesis.blockID.slice(-8), 16) !== options.chainId) throw new Error('TRON endpoint chain ID mismatch.')
    },
    checkFunctions,
    async checkToken(address, authorization) {
      const signatures = authorization ? [authorization === 'transfer'
        ? 'transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)'
        : 'receiveWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)'] : []
      await checkFunctions(address, signatures)
    },
    checkSigner: address => permissions(address, [address]),
    signTypedData: async data => {
      const types = Object.fromEntries(Object.entries(data.types).map(([name, fields]) => [name, [...fields]]))
      const signature = await nodeCall('typed data signing', () => tronWeb.trx.signTypedData(data.domain, types, data.message))
      return P.SignatureSchema.parse(signature.startsWith('0x') ? signature : `0x${signature}`)
    },
    call: constantCall,
    async simulateCall(to, data, from) { await executeConstantCall(to, data, from) },
    confirmedCall: (to, data) => constantCall(to, data, owner, true),
    checkTransfer,
    async send(to, data, from = owner, onPrepared) {
      let signed
      let hash: Hex
      try {
        if (from && owner && !P.isSameAddress(from, owner)) throw new InvalidRequestError('Configured sender mismatch.')
        const tx = await build(to, data, from)
        signed = await nodeCall('transaction signing', () => tronWeb.trx.sign(tx))
        hash = P.Bytes32Schema.parse(`0x${signed.txID}`)
        await onPrepared?.(hash)
      } catch (cause) { throw new TransactionNotSubmittedError(cause) }
      return broadcastSigned(signed, hash)
    },
    async signTransaction(to, data, expires) {
      const tx = await build(to, data)
      if (expires && tx.raw_data.expiration > Date.parse(expires)) {
        const { utils } = await import('tronweb')
        tx.raw_data.expiration = Date.parse(expires)
        if (tx.raw_data.expiration <= Date.now()) throw new Error('Charge challenge expired.')
        const proto = utils.transaction.txJsonToPb(tx)
        tx.raw_data_hex = utils.transaction.txPbToRawDataHex(proto)
        tx.txID = utils.transaction.txPbToTxID(proto).replace(/^0x/, '')
      }
      if (owner && data.startsWith('0xa9059cbb')) await checkTransfer(to, data, owner, tx.raw_data.fee_limit ?? 0)
      return encodeSignedTransaction(await nodeCall('transaction signing', () => tronWeb.trx.sign(tx)))
    },
    async checkReferenceBlock(envelope) {
      const { raw_data: raw } = await decodeSignedTransaction(envelope)
      if (!/^[0-9a-f]{4}$/i.test(raw.ref_block_bytes) || !/^[0-9a-f]{16}$/i.test(raw.ref_block_hash)) throw new Errors.VerificationFailedError({ reason: 'Invalid TRON reference block.' })
      const head = (await nodeCall('head lookup', () => tronWeb.trx.getCurrentBlock())).block_header.raw_data.number
      const height = head - ((head - Number.parseInt(raw.ref_block_bytes, 16)) & 0xffff)
      if (height < 0) throw new Errors.VerificationFailedError({ reason: 'Invalid TRON reference block height.' })
      const reference = await nodeCall('reference block lookup', () => tronWeb.trx.getBlockByNumber(height))
      if (reference.blockID.slice(16, 32).toLowerCase() !== raw.ref_block_hash.toLowerCase()) throw new Errors.VerificationFailedError({ reason: 'Transaction reference block belongs to another chain or fork.' })
    },
    async inspectTransaction(envelope, expectedPayer) {
      const tx = await decodeSignedTransaction(envelope).catch(() => { throw new Errors.VerificationFailedError({ reason: 'Invalid signed transaction protobuf.' }) })
      const contract = tx.raw_data.contract[0]!
      const value = contract.parameter.value as { owner_address: string; contract_address: string; data: string; call_value?: number; call_token_value?: number }
      const from = P.normalizeAddress(value.owner_address)
      if (expectedPayer && !P.isSameAddress(from, expectedPayer)) throw new Errors.VerificationFailedError({ reason: 'Transaction signer mismatch.' })
      if (BigInt(value.call_value ?? 0) !== 0n || BigInt(value.call_token_value ?? 0) !== 0n ||
          !Number.isSafeInteger(tx.raw_data.expiration) ||
          !Number.isSafeInteger(tx.raw_data.fee_limit) || tx.raw_data.fee_limit! <= 0) throw new Errors.VerificationFailedError({ reason: 'Invalid token transfer transaction.' })
      if (tx.raw_data.expiration <= Date.now()) throw new Errors.PaymentExpiredError()
      let recovered: string | string[]
      try { recovered = tronWeb.trx.ecRecover(tx) }
      catch { throw new Errors.VerificationFailedError({ reason: 'Invalid TRON transaction signatures.' }) }
      await permissions(from, (Array.isArray(recovered) ? recovered : [recovered]).map(P.normalizeAddress), contract.Permission_id ?? 0)
      return { hash: P.TransactionIdSchema.parse(tx.txID), from, to: P.normalizeAddress(value.contract_address), data: `0x${value.data.toLowerCase()}` as Hex, expiration: tx.raw_data.expiration, feeLimit: tx.raw_data.fee_limit! }
    },
    async broadcast(envelope) {
      const tx = await decodeSignedTransaction(envelope)
      const hash = P.TransactionIdSchema.parse(tx.txID)
      return broadcastSigned(tx, hash)
    },
    async info(hash, solidified) {
      return nodeCall('transaction lookup', () => solidified
        ? tronWeb.trx.getTransactionInfo(hash.slice(2))
        : tronWeb.trx.getUnconfirmedTransactionInfo(hash.slice(2)))
    },
    async blockNumber() { return (await nodeCall('head lookup', () => tronWeb.trx.getCurrentBlock())).block_header.raw_data.number },
  }
}

export async function waitForReceipt(transport: TronTransport, hash: Hex, options: ConfirmationOptions = {}): Promise<TransactionReceipt> {
  const end = Date.now() + (options.timeoutMs ?? 60_000)
  const confirmations = requiredConfirmations(options)
  do {
    const info = await transport.info(hash, options.solidified)
    const status = await receiptStatus(transport, hash, info, confirmations)
    if (status === 'reverted') throw new TransactionRevertedError(hash)
    if (status === 'success') return info
    if (Date.now() >= end) break
    await new Promise(resolve => setTimeout(resolve, options.pollIntervalMs ?? 1000))
  } while (Date.now() <= end)
  throw new TransactionOutcomeUnknownError(hash, new Error('Transaction confirmation timed out.'))
}

export async function transactionStatus(transport: TronTransport, hash: Hex, options: ConfirmationOptions = {}): Promise<'pending' | 'success' | 'reverted'> {
  const confirmations = requiredConfirmations(options)
  return receiptStatus(transport, hash, await transport.info(hash, options.solidified), confirmations)
}

function requiredConfirmations(options: ConfirmationOptions): number {
  const confirmations = options.minConfirmations ?? 1
  if (!Number.isSafeInteger(confirmations) || confirmations < 1) throw new InvalidRequestError('At least one confirmation is required.')
  return confirmations
}

async function receiptStatus(transport: TronTransport, hash: Hex, info: TransactionReceipt, confirmations: number): Promise<'pending' | 'success' | 'reverted'> {
  if (!Number.isSafeInteger(info.blockNumber)) return 'pending'
  if (info.id && info.id.toLowerCase().replace(/^0x/, '') !== hash.slice(2)) throw new Errors.InternalPaymentError()
  if ((info.receipt?.result && info.receipt.result !== 'SUCCESS') || (info.result && info.result !== 'SUCCESS')) return 'reverted'
  if (await transport.blockNumber() - info.blockNumber! + 1 < confirmations) return 'pending'
  return info.receipt?.result === 'SUCCESS' ? 'success' : 'pending'
}

export function createContractSignatureVerifier(transport: TronTransport): P.ContractVerifier {
  return async (signer, digest, signature) => {
    try {
      const data = encodeFunctionData({ abi: parseAbi(['function isValidSignature(bytes32,bytes) view returns (bytes4)']), functionName: 'isValidSignature', args: [digest, signature] })
      return (await transport.call(signer, data)).slice(0, 10).toLowerCase() === '0x1626ba7e'
    } catch { return false }
  }
}
