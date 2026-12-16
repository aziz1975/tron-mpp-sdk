import type { Method } from 'mppx'
import { Mppx as Base, type Transport } from 'mppx/server'
import { toNodeListener } from './NodeListener.js'

export const Mppx: typeof Base = { ...Base, toNodeListener }

// Preserve the namespace types exposed by the original mppx re-export.
export declare namespace Mppx {
  type Methods = Base.Methods
  type Mppx<M extends Methods = Methods, T extends Transport.AnyTransport = Transport.Http> = Base.Mppx<M, T>
  namespace create {
    type Config<M extends Methods = Methods, T extends Transport.AnyTransport = Transport.Http> = Base.create.Config<M, T>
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
