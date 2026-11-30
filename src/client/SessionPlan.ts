import { bytesToHex, type Hex } from 'viem'
import * as P from '../protocol/Primitives.js'
import * as S from '../protocol/Session.js'

/** Plan one unit from the last acknowledged cumulative amount and current escrow balance. */
export function planSessionPayment(challenge: S.Challenge, payer: string, channel: S.Channel | undefined,
  acceptedCumulative: string, maxDeposit: string): S.PaymentPlan {
  const request = challenge.request
  const { chainId, escrowContract, channelId, feePayer } = request.methodDetails
  const price = BigInt(request.amount)
  const delta = BigInt(request.methodDetails.minVoucherDelta ?? '0')
  const accepted = BigInt(acceptedCumulative)
  const settled = BigInt(channel?.settled ?? '0')
  const next = (accepted > settled ? accepted : settled) + (price > delta ? price : delta)
  const cumulativeAmount = P.Uint128Schema.parse(next.toString())
  const deposit = BigInt(channel?.deposit ?? '0')
  if (channelId && channel && next <= deposit && deposit - settled >= price) return { action: 'voucher', channelId, cumulativeAmount }
  const cap = BigInt(P.Uint128Schema.parse(maxDeposit))
  const suggested = BigInt(request.suggestedDeposit ?? request.amount)
  const requiredBalance = settled + price
  let required = next > requiredBalance ? next : requiredBalance
  if (feePayer && required - deposit <= price) required = deposit + price + 1n
  const target = suggested > required ? (suggested < cap ? suggested : cap) : required
  if (target < required || target <= deposit || target > cap) throw new Error('Session deposit exceeds client policy.')
  const amount = (target - deposit).toString()
  const formats = request.methodDetails.credentialTypes ?? ['hash']
  const type = formats.find(t => t === 'hash' || feePayer)
  if (!type) throw new Error('No supported session funding method.')
  if (type === 'hash') return channelId ? { action: 'topUp', type, channelId, additionalDeposit: amount }
    : { action: 'open', type, deposit: amount, cumulativeAmount }
  const random = () => bytesToHex(crypto.getRandomValues(new Uint8Array(32)))
  const salt = random()
  const from = P.normalizeAddress(payer)
  const payee = request.recipient, token = request.currency
  const id: Hex = channelId ?? P.computeChannelId({ payer, payee, token, salt, escrowContract, chainId })
  const deadline = String(Math.floor(Math.min(Date.now() + 300_000, challenge.expires ? Date.parse(challenge.expires) : Infinity) / 1000))
  if (type === 'permit2') {
    const authorization = { from, permitted: { token, amount }, nonce: BigInt(random()).toString(), deadline,
      witness: channelId ? { channelId } : { payee, salt, authorizedSigner: P.zeroAddress } }
    return channelId ? { action: 'voucher', channelId, cumulativeAmount, deposit: { action: 'topUp', type, authorization } }
      : { action: 'open', type, channelId: id, cumulativeAmount, authorization, salt }
  }
  const nonce = channelId ? P.topUpNonce({ channelId, additionalDeposit: amount, from, salt }) : P.authorizationNonce({ from, payee, token, salt })
  const authorization = { from, to: escrowContract, value: amount, validAfter: '0', validBefore: deadline, nonce }
  return channelId ? { action: 'voucher', channelId, cumulativeAmount, deposit: { action: 'topUp', type, authorization, salt } }
    : { action: 'open', type, channelId: id, cumulativeAmount, authorization, salt }
}
