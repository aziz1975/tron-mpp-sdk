import { Challenge, Constants } from 'mppx'

/** Authorization is implicit. Only Payment-Authorization may be advertised. */
export function credentialHeader(header: string | undefined) {
  if (header === undefined) return Constants.Headers.authorization
  if (header === Constants.Headers.paymentAuthorization) return header
  throw new Error('Unsupported Payment credential header.')
}

/** The top-level description is display text. The entire request remains bound. */
export function serializeBinding({ description: _description, ...bound }: Challenge.Challenge): string {
  return Challenge.serialize(bound)
}

export function matchesBinding(saved: unknown, binding: string): boolean {
  if (saved === binding) return true
  // Older stores contain the full serialized challenge, including its description.
  if (typeof saved !== 'string' || !saved.includes(', description=')) return false
  try { return serializeBinding(Challenge.deserialize(saved)) === binding }
  catch { return false }
}
