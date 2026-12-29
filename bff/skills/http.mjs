import { Refusal } from './governance.ts'

export function skillsHttp(resolve, prefix = '') {
  return async (request, response) => {
    const reply = (status, data) => {
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify(data))
    }
    try {
      if (request.method === 'GET' && request.url === prefix + '/catalog') {
        return reply(200, await (await resolve(request)).catalog())
      }
      if (request.method !== 'POST' || request.url !== prefix + '/runs') return reply(404, {})
      if (request.headers['content-type'] !== 'application/json') return reply(415, {})
      let body = ''
      request.setEncoding('utf8')
      for await (const chunk of request) {
        body += chunk
        if (body.length > 4096) return reply(413, {})
      }
      let operation
      try { operation = JSON.parse(body) } catch { return reply(400, {}) }
      return reply(200, await (await resolve(request)).run(operation))
    } catch (error) {
      return reply(error instanceof Refusal ? error.status : 503, {})
    }
  }
}
