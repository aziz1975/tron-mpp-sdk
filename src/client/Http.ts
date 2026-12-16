import { Constants, Credential } from 'mppx'
import { Transport } from 'mppx/client'
import { credentialHeader } from '../protocol/Http.js'

// mppx normalizes an explicit header="Authorization" to an absent parameter.
// Keep track of its presence per Payment offer, ignoring commas and parameter
// names inside quoted descriptions. mppx parses the actual values.
function advertisedHeaders(response: Response) {
  const raw = response.headers.get(Constants.Headers.wwwAuthenticate)
  if (response.status !== 402 || !raw) return []
  return raw.replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .split(/(?:^|,)\s*Payment\s+/i).slice(1)
    .map(params => /(?:^|,)\s*header\s*=/i.test(params))
}

export function paymentTransport(http = Transport.http()): ReturnType<typeof Transport.http> {
  return {
    ...http,
    async getChallenges(response, request) {
      const challenges = await http.getChallenges(response, request)
      const advertised = advertisedHeaders(response)
      return challenges.filter((challenge, index) => challenge.header === undefined
        ? !advertised[index]
        : challenge.header === Constants.Headers.paymentAuthorization)
    },
    setCredential(request, credential, options) {
      const field = credentialHeader(options?.challenge?.header)
      const other = field === Constants.Headers.authorization ? Constants.Headers.paymentAuthorization : Constants.Headers.authorization
      const headers = new Headers(request.headers)
      if (Credential.extractPaymentScheme(headers.get(other) ?? '')) headers.delete(other)
      return http.setCredential({ ...request, headers }, credential, options)
    },
  }
}
