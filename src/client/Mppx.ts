import type { Method } from 'mppx'
import { Mppx as Base, type Transport } from 'mppx/client'
import { paymentTransport } from './Http.js'

export const Mppx: typeof Base = {
  ...Base,
  create(config) {
    const transport = config.transport
    if (transport && transport.name !== 'http') return Base.create(config)
    return Base.create({ ...config, transport: paymentTransport(transport) as typeof transport })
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
