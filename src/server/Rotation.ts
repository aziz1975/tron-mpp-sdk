import { Challenge, type Credential, type Method } from 'mppx'
import { Mppx as Base, type Transport } from 'mppx/server'
import { decodeCredential, getCredential } from './Challenges.js'

export type Server = Omit<Base.Mppx<Base.Methods, Transport.Http>, 'methods'> & { methods: readonly Method.AnyServer[] }
type Route = (request: Request) => Promise<unknown>
type Factory = (...options: unknown[]) => Route

// Every mppx instance verifies one key. Select the instance before running any
// payment logic, so a failure can never trigger a second settlement attempt.
export function withRotation(current: Server, previous: { secretKey: string; server: Server }[]): Server {
  function select(credential: Credential.Credential | null) {
    if (!credential) return current
    return previous.find(({ secretKey }) => Challenge.verify(credential.challenge, { secretKey }))?.server ?? current
  }

  function routeFor(factories: Map<Server, Factory>) {
    const factory = factories.get(current)!
    return Object.assign((...options: unknown[]) => {
      const routes = new Map<Server, Route>()
      for (const [server, configure] of factories) routes.set(server, configure(...options))
      const primary = routes.get(current)!
      return Object.assign((request: Request) => {
        let credential
        try { credential = getCredential(request) }
        catch { return primary(request) } // Let the transport produce its normal error response.
        return routes.get(select(credential))!(request)
      }, primary)
    }, factory)
  }

  const servers = [current, ...previous.map(entry => entry.server)]
  const result = { ...current }
  if (previous.length) {
    // mppx exports the same factory under shorthand, wire and nested names.
    const factories = new Map<Factory, Factory>()
    for (const [key, value] of Object.entries(current)) {
      if (Base.reservedMppxKeys.has(key as Base.ReservedKey) || typeof value !== 'function') continue
      const factory = value as Factory
      if (!factories.has(factory)) {
        const handlers = servers.map(server => [server, Reflect.get(server, key)] as const)
        factories.set(factory, routeFor(new Map(handlers)))
      }
      Reflect.set(result, key, factories.get(factory))
    }
    for (const name of new Set(current.methods.map(method => method.name))) {
      const nested = Reflect.get(current, name) as Record<string, Factory>
      Reflect.set(result, name, Object.fromEntries(Object.entries(nested).map(([key, fn]) => [key, factories.get(fn)])))
    }
    // compose accepts method objects, factory references or wire names.
    const compose = (server: Server) => (...entries: unknown[]) => {
      const mapped = entries.map(entry => {
        const [ref, options] = entry as [Method.AnyServer | string | (Factory & { _method: Method.AnyServer }), unknown]
        const method = typeof ref === 'function' ? ref._method : ref
        const index = typeof method === 'string' ? -1 : current.methods.indexOf(method)
        return [server.methods[index] ?? ref, options]
      })
      return Reflect.apply(server.compose, server, mapped) as Route
    }
    Object.assign(result, { compose: routeFor(new Map(servers.map(server => [server, compose(server)]))) })
    for (const key of ['on', 'onChallengeCreated', 'onPaymentFailed', 'onPaymentSuccess'] as const) {
      result[key] = (...args: unknown[]) => {
        const unsubscribe = servers.map(server => Reflect.apply(server[key], server, args) as Base.Unsubscribe)
        return () => unsubscribe.forEach(remove => remove())
      }
    }
  }
  for (const key of ['validateCredential', 'verifyCredential', 'broadcastCredential'] as const) {
    Object.assign(result, {
      [key]: async (input: string | Credential.Credential, options?: Base.VerifyCredentialOptions) => {
        const credential = typeof input === 'string' ? decodeCredential(input) : input
        return select(credential)[key](credential, options)
      },
    })
  }
  return result
}

// Previous keys are verification-only. Sign every retry with the current key
// before the method transport records the challenge in the shared store.
export function retryWithCurrentKey(method: Method.AnyServer, fallback: Transport.Http, secretKey: string) {
  const transport: Transport.Http = method.transport ?? fallback
  if (transport.name !== 'http') throw new Error('Secret rotation requires HTTP payment methods.')
  function signRetry({ id: _id, ...fields }: Challenge.Challenge) {
    return Challenge.from({ ...fields, secretKey })
  }
  const rotated: Transport.Http = {
    ...transport,
    bindCredential(options) {
      // This is the new route challenge, separate from the signed echo.
      // Keep failure events and their retry challenge IDs in sync.
      options.challenge.id = signRetry(options.challenge).id
      return transport.bindCredential ? transport.bindCredential(options) : options.credential
    },
    respondChallenge(options) {
      // An early configuration error may skip bindCredential entirely.
      return transport.respondChallenge({ ...options, challenge: signRetry(options.challenge) })
    },
  }
  return { ...method, transport: rotated }
}
