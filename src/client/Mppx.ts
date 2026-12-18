import type { Method } from 'mppx'
import { Fetch, Mppx as Base, type Transport } from 'mppx/client'
import { preparedFetch, redirectSafeFetch } from './Redirects.js'
import { paymentTransport } from './Http.js'

export const Mppx: typeof Base = {
  ...Base,
  create(config) {
    const transport = config.transport
    if (transport && transport.name !== 'http') return Base.create(config)
    const raw = Fetch.unwrapFetch(config.fetch ?? globalThis.fetch)
    const acceptPaymentPolicy = config.acceptPaymentPolicy ??
      (config.polyfill !== false && typeof globalThis.location !== 'undefined' ? 'same-origin' : 'always')
    const options = { ...config, acceptPaymentPolicy, transport: paymentTransport(transport) as typeof transport }
    const client = Base.create({ ...options, fetch: redirectSafeFetch(raw) })
    // mppx's global polyfill uses globalThis.fetch even when a custom fetch is supplied.
    if (config.polyfill !== false) globalThis.fetch = client.fetch
    // Each prepared request has its own redirect history. Mirror subscriptions
    // so discovery and pay() still use this client's credential callbacks.
    const events = Fetch.createEventDispatcher<typeof client.methods, Response>()
    const on = client.on
    client.on = (name, handler) => {
      const unsubscribe = on(name, handler)
      const remove = events.on(name, handler)
      return () => {
        unsubscribe()
        remove()
      }
    }
    client.onChallengeReceived = handler => client.on('challenge.received', handler)
    client.onCredentialCreated = handler => client.on('credential.created', handler)
    client.onPaymentFailed = handler => client.on('payment.failed', handler)
    client.prepareRequest = (async (input: RequestInfo | URL, init?: RequestInit, prepare?: Base.prepareRequest.Options<typeof client.methods>) => {
      const discovery = Base.create({ ...options, polyfill: false, fetch: preparedFetch(raw, input, init) })
      discovery.onChallengeReceived(payload => events.emit('challenge.received', payload))
      discovery.onCredentialCreated(payload => events.emit('credential.created', payload))
      discovery.onPaymentFailed(payload => events.emit('payment.failed', payload))
      return discovery.prepareRequest(input, init, prepare)
    }) as typeof client.prepareRequest
    return client
  },
}

// Preserve the namespace types exposed by the original mppx re-export.
export declare namespace Mppx {
  type Methods = Base.Methods
  type Mppx<M extends Methods = Methods, T extends Transport.AnyTransport = Transport.Transport> = Base.Mppx<M, T>
  type PreparedPayment<M extends readonly Method.AnyClient[] = readonly Method.AnyClient[], T extends Transport.AnyTransport = Transport.Transport> = Base.PreparedPayment<M, T>
  type PreparedRequest<M extends readonly Method.AnyClient[], Required extends boolean = false> = Base.PreparedRequest<M, Required>
  namespace PreparedRequest {
    type Redirect = Base.PreparedRequest.Redirect
    type Payment<M extends readonly Method.AnyClient[]> = Base.PreparedRequest.Payment<M>
  }
  namespace create {
    type Config<M extends Methods = Methods, T extends Transport.AnyTransport = Transport.Transport> = Base.create.Config<M, T>
  }
  namespace createCredential {
    type Options<M extends readonly Method.AnyClient[] = readonly Method.AnyClient[], T extends Transport.AnyTransport = Transport.Transport> = Base.createCredential.Options<M, T>
  }
  namespace preparePayment {
    type Options<M extends readonly Method.AnyClient[] = readonly Method.AnyClient[], T extends Transport.AnyTransport = Transport.Transport> = Base.preparePayment.Options<M, T>
  }
  namespace prepareRequest {
    type Options<M extends readonly Method.AnyClient[] = readonly Method.AnyClient[], Required extends boolean = false> = Base.prepareRequest.Options<M, Required>
  }
}
