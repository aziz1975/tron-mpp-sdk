import { Errors, z, type Store } from 'mppx'
import { TransactionOutcomeUnknownError } from '../protocol/Errors.js'

const Entry = z.object({ attempt: z.string(), keys: z.array(z.string()), until: z.number() })
const Entries = z.array(Entry)

/** Serialize installation of the durable challenge and proof markers. Only in-flight
 * installations share this key. Once installed, permanent markers live separately. */
export class ChargeReservations {
  private readonly key: string
  constructor(private readonly store: Store.AtomicStore, chainId: number) {
    this.key = `tron:charge:admission:${chainId}`
  }

  async acquire(keys: string[], expires?: string): Promise<() => Promise<void>> {
    const attempt = crypto.randomUUID()
    // Installation and crash cleanup hold a bounded lease. Settlement is fenced by
    // the journal transition and proof ownership as well.
    const until = Math.min(expires ? Date.parse(expires) : Infinity, Date.now() + 60_000)
    await this.store.update(this.key, raw => {
      const now = Date.now()
      const entries = Entries.parse(raw ?? []).filter(entry => entry.until > now)
      if (until <= now) throw new Errors.VerificationFailedError({ reason: 'Challenge expired.' })
      if (entries.some(entry => entry.keys.some(key => keys.includes(key)))) throw new TransactionOutcomeUnknownError()
      return { op: 'set', value: [...entries, { keys, attempt, until }], result: undefined }
    })
    return async () => {
      await this.store.update(this.key, raw => {
        const entries = Entries.parse(raw ?? []).filter(entry => entry.attempt !== attempt)
        return entries.length ? { op: 'set', value: entries, result: undefined } : { op: 'delete', result: undefined }
      })
    }
  }
}
