import { Receipt } from 'mppx'
import type { Hex } from 'viem'
import type * as S from '../protocol/Session.js'
import * as P from '../protocol/Primitives.js'
import { SessionError } from '../protocol/Errors.js'
import type { SessionState } from './SessionStore.js'

export function needVoucherEvent(parameters: { channelId: Hex; requiredCumulative: string; acceptedCumulative: string; deposit: string }): string {
  const data = { channelId: P.Bytes32Schema.parse(parameters.channelId), requiredCumulative: P.Uint128Schema.parse(parameters.requiredCumulative),
    acceptedCumulative: P.Uint128Schema.parse(parameters.acceptedCumulative), deposit: P.Uint128Schema.parse(parameters.deposit) }
  return `event: payment-need-voucher\ndata: ${JSON.stringify(data)}\n\n`
}
export function receiptEvent(receipt: Receipt.Receipt): string {
  return `event: payment-receipt\ndata: ${JSON.stringify(receipt)}\n\n`
}

export function meteredStream(parameters: {
  challenge: S.Challenge; channelId: Hex; initial: SessionState
  /** Each item is a complete SSE frame costing one service unit. */
  frames: (signal: AbortSignal) => AsyncIterable<string>
  consume: () => Promise<SessionState>
  state: () => Promise<SessionState | null>
  onFinish: () => void
}, owner: AbortController): Response {
  const { challenge, channelId } = parameters
  const encoder = new TextEncoder()
  let state = parameters.initial
  let finished = false
  const receipt = () => Receipt.from({ method: 'tron', intent: 'session', status: 'success', reference: channelId, channelId,
    challengeId: challenge.id, chainId: challenge.request.methodDetails.chainId, timestamp: new Date().toISOString(),
    acceptedCumulative: state.acceptedCumulative, spent: state.spent, ...(state.txHash ? { txHash: state.txHash } : {}) })
  const iterator = parameters.frames(owner.signal)[Symbol.asyncIterator]()
  let streamController: ReadableStreamDefaultController<Uint8Array>
  function finish(sendReceipt: boolean) {
    if (finished) return
    finished = true
    owner.signal.removeEventListener('abort', replaced)
    owner.abort()
    parameters.onFinish()
    if (sendReceipt) {
      streamController.enqueue(encoder.encode(receiptEvent(receipt())))
      streamController.close()
    }
    void Promise.resolve(iterator.return?.()).catch(() => {})
  }
  function replaced() { finish(true) }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller
      owner.signal.addEventListener('abort', replaced, { once: true })
    },
    async pull(controller) {
      try {
        const frame = await iterator.next()
        if (finished) return
        if (frame.done) { finish(true); return }
        state = await parameters.consume()
        if (!finished) controller.enqueue(encoder.encode(frame.value))
      } catch (error) {
        if (finished) return
        if (error instanceof SessionError && error.code === 'insufficient-balance') {
          state = await parameters.state() ?? state
          if (finished) return
          controller.enqueue(encoder.encode(needVoucherEvent({ channelId, acceptedCumulative: state.acceptedCumulative, deposit: state.deposit,
            requiredCumulative: (BigInt(state.spent) + BigInt(challenge.request.amount)).toString() })))
          finish(true)
        } else if (error instanceof SessionError && error.code === 'stream-replaced') finish(true)
        else { finish(false); controller.error(error) }
      }
    },
    cancel() { finish(false) },
  }, { highWaterMark: 0 })
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream', 'Payment-Receipt': Receipt.serialize(receipt()) } })
}
