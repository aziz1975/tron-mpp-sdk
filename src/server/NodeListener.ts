import type { ServerResponse } from 'node:http'
import { Constants } from 'mppx'
import { Mppx } from 'mppx/server'

// mppx stages receipt headers before the application chooses a status. Node
// calls writeHead for both explicit and implicit headers (write, end, flush).
function deferReceipt(response: ServerResponse) {
  const name = Constants.Headers.paymentReceipt
  const receipt = response.getHeader(name)
  if (receipt === undefined) return
  response.removeHeader(name)
  const writeHead = response.writeHead
  response.writeHead = function (statusCode, ...args) {
    response.writeHead = writeHead
    if (statusCode < 400) response.setHeader(name, receipt)
    return Reflect.apply(writeHead, this, [statusCode, ...args])
  }
}

// Preserve both the HTTP and streaming overloads of the upstream listener.
export const toNodeListener = ((...args: Parameters<typeof Mppx.toNodeListener>) => {
  const listen = Mppx.toNodeListener(...args)
  return async (request, response) => {
    const result = await listen(request, response)
    if (result.status === 200 && !response.headersSent) deferReceipt(response)
    return result
  }
}) as typeof Mppx.toNodeListener
