import type { Types } from 'tronweb'
import { bytesToHex, hexToBytes, sha256, type Hex } from 'viem'

/** Only raw_data (field 1) and signatures (repeated field 2) belong in a signed payment. */
export async function decodeSignedTransaction(envelope: string) {
  if (envelope.length > 131072 || !/^(?:0x)?(?:[0-9a-fA-F]{2})+$/.test(envelope)) throw new Error('Expected signed transaction protobuf hex.')
  const bytes = hexToBytes(`0x${envelope.replace(/^0x/, '')}`)
  let offset = 0
  let raw: Hex | undefined
  const signature: string[] = []
  while (offset < bytes.length) {
    const tag = bytes[offset++]
    let length = 0, shift = 0
    for (;;) {
      const byte = bytes[offset++]
      if (byte === undefined || shift > 14) throw new Error('Invalid protobuf field length.')
      length += (byte & 127) << shift
      if (byte < 128) break
      shift += 7
    }
    if (!length || offset + length > bytes.length) throw new Error('Truncated protobuf field.')
    const value = bytesToHex(bytes.subarray(offset, offset + length))
    offset += length
    if (tag === 10 && !raw) raw = value
    else if (tag === 18 && length === 65) signature.push(value.slice(2))
    else throw new Error('Unexpected signed transaction field.')
  }
  if (!raw || !signature.length) throw new Error('Transaction raw_data and signatures are required.')
  const { utils } = await import('tronweb')
  const tx: Types.SignedTransaction = { visible: false, raw_data_hex: raw.slice(2), txID: sha256(raw).slice(2), signature,
    raw_data: utils.deserializeTx.deserializeTransaction('TriggerSmartContract', raw.slice(2)) }
  // Re-encoding the supported raw_data must account for every signed byte.
  if (!utils.transaction.txCheck(tx)) throw new Error('Signed transaction raw_data mismatch.')
  return tx
}

export async function encodeSignedTransaction(tx: Types.SignedTransaction): Promise<Hex> {
  const { utils } = await import('tronweb')
  if (!utils.transaction.txCheck(tx)) throw new Error('Signed transaction raw_data mismatch.')
  const proto = utils.transaction.txJsonToPb(tx)
  for (const sig of tx.signature) proto.addSignature(hexToBytes(`0x${sig}`))
  return bytesToHex(proto.serializeBinary())
}
