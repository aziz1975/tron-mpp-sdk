import type { Method } from 'mppx'
import { Mppx as Base, type Transport } from 'mppx/server'
import { getCredential } from './Challenges.js'
import { toNodeListener } from './NodeListener.js'
import { retryWithCurrentKey, withRotation, type Server } from './Rotation.js'

function create<const M extends Base.Methods, const T extends Transport.AnyTransport = Transport.Http>(
  config: Mppx.create.Config<M, T>,
): Base.Mppx<M, T> {
  const { secretKey, ...options } = config
  const keys = typeof secretKey === 'string' || secretKey === undefined ? undefined : secretKey
  if (keys && (!Array.isArray(keys) || !keys.length || keys.some(key => typeof key !== 'string' || !key))) {
    throw new Error('Invalid challenge secret key list.')
  }
  const active = typeof secretKey === 'string' ? secretKey : keys?.[0]
  const primary = Base.create<M, T>({ ...options, secretKey: active })
  if (primary.transport.name !== 'http') {
    if (keys) throw new Error('Secret rotation requires HTTP transport.')
    return primary
  }
  const current = primary as unknown as Server
  if (!config.transport) {
    current.transport.getCredential = request => {
      const credential = getCredential(request)
      const separateHeader = credential?.challenge.header !== undefined
      return separateHeader === Boolean(config.requiresAuth) ? credential : null
    }
  }
  const previous = keys ? keys.slice(1).map(key => {
    const methods = current.methods.map(method => retryWithCurrentKey(method, current.transport, keys[0]))
    const server = Base.create<M, T>({ ...options, methods: methods as unknown as M, secretKey: key })
    return { secretKey: key, server: server as unknown as typeof current }
  }) : []
  return withRotation(current, previous) as unknown as Base.Mppx<M, T>
}

export const Mppx: Omit<typeof Base, 'create'> & { create: typeof create } = { ...Base, create, toNodeListener }

// Preserve the namespace types exposed by the original mppx re-export.
export declare namespace Mppx {
  type Methods = Base.Methods
  type Mppx<M extends Methods = Methods, T extends Transport.AnyTransport = Transport.Http> = Base.Mppx<M, T>
  namespace create {
    type Config<M extends Methods = Methods, T extends Transport.AnyTransport = Transport.Http> = Omit<Base.create.Config<M, T>, 'secretKey'> & {
      /** Current secret followed by previous verification keys during rotation. */
      secretKey?: string | readonly [string, ...string[]] | undefined
    }
  }
  type ServerEventMap<M extends readonly Method.Method[] = readonly Method.Method[], T extends Transport.AnyTransport = Transport.AnyTransport> = Base.ServerEventMap<M, T>
  type ServerEventName<M extends readonly Method.Method[] = readonly Method.Method[], T extends Transport.AnyTransport = Transport.AnyTransport> = Base.ServerEventName<M, T>
  type ServerEventEnvelope<M extends readonly Method.Method[] = readonly Method.Method[], T extends Transport.AnyTransport = Transport.AnyTransport> = Base.ServerEventEnvelope<M, T>
  type ServerEventPayload<M extends readonly Method.Method[] = readonly Method.Method[], T extends Transport.AnyTransport = Transport.AnyTransport, N extends ServerEventName<M, T> = ServerEventName<M, T>> = Base.ServerEventPayload<M, T, N>
  type ServerEventHandler<M extends readonly Method.Method[] = readonly Method.Method[], T extends Transport.AnyTransport = Transport.AnyTransport, N extends ServerEventName<M, T> = ServerEventName<M, T>> = Base.ServerEventHandler<M, T, N>
  type ServerMethodDescriptor<M extends Pick<Method.Method, 'intent' | 'name'> = Method.Method> = Base.ServerMethodDescriptor<M>
  type ServerOffer<M extends Method.Method = Method.Method> = Base.ServerOffer<M>
  type ServerOfferMethodDescriptor<M extends Method.Method = Method.Method> = Base.ServerOfferMethodDescriptor<M>
  type SelectOffers<M extends readonly Method.Method[]> = Base.SelectOffers<M>
  type ChallengeContext<M extends Method.Method = Method.Method, T extends Transport.AnyTransport = Transport.AnyTransport> = Base.ChallengeContext<M, T>
  type PaymentFailedContext<M extends Method.Method = Method.Method, T extends Transport.AnyTransport = Transport.AnyTransport> = Base.PaymentFailedContext<M, T>
  type PaymentSuccessContext<M extends Method.Method = Method.Method, T extends Transport.AnyTransport = Transport.AnyTransport> = Base.PaymentSuccessContext<M, T>
  type MethodFn<M extends Method.Method, T extends Transport.AnyTransport, D extends Record<string, unknown>> = Base.MethodFn<M, T, D>
  type AnyMethodFn = Base.AnyMethodFn
  type MissingReceiptResponseError = Base.MissingReceiptResponseError
  type VerifyCredentialOptions = Base.VerifyCredentialOptions
  type ReservedKey = Base.ReservedKey
  type Unsubscribe = Base.Unsubscribe
}
