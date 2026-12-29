// Local responses for the actual Console Hub, Settings and conversational client.
// The sample is synthetic. No upstream proxy, credentials, data release or external model.
import { randomUUID } from 'node:crypto'

const profile = { provider: 'openai-compatible', model: 'Local simulation', endpoint: 'https://fixture.invalid' }
const scenario = { id: 'demo-web', guidanceId: 'demo-general', evidenceMode: 'sample',
  target: { cluster: 'demo', namespace: 'team-a', workload: { name: 'web', kind: 'Deployment' } } }

export function fixtureHub(skills) {
  const conversations = new Map()
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    const send = (payload, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(payload))
    }
    const reply = (data, kind = 'InvestigationResult') => send({ apiVersion: 'console.openkubes.io/v0alpha1', kind, data })
    const owner = req.headers.cookie?.match(/(?:^|; )ok270_fixture_owner=([a-f0-9]{48})(?:;|$)/)?.[1]
    if (!owner) return send({}, 403)
    if (req.method === 'GET' && req.url === '/settings/okai') {
      return send({ mode: 'deployment', revision: 'local', profiles: [profile], active: profile,
        blocked: false, keyConfigured: false, status: null })
    }
    if (req.method === 'GET' && req.url === '/investigations/scenarios') {
      return reply({ ...profile, scenarios: [scenario] }, 'InvestigationScenarioList')
    }
    try {
      let body = {}
      if (req.method === 'POST') {
        if (req.headers['x-csrf-token'] !== owner || req.headers['content-type'] !== 'application/json') return send({}, 403)
        let text = ''
        req.setEncoding('utf8')
        for await (const chunk of req) {
          text += chunk
          if (text.length > 4096) return send({}, 413)
        }
        body = JSON.parse(text)
      }
      const now = Date.now()
      for (const [key, entry] of conversations) if (entry.expires <= now) conversations.delete(key)
      if (req.method === 'POST' && req.url === '/investigations') {
        const general = body.scenarioId === scenario.guidanceId
        if (!general && body.scenarioId !== scenario.id) return send({}, 400)
        if (conversations.size >= 64) return send({}, 429)
        const id = randomUUID()
        const expires = now + (general ? 600000 : 60000)
        const decision = randomUUID()
        conversations.set(id, { owner, expires, decision, general, messages: [] })
        return reply({ ...profile, id, expires, decision, evidenceMode: general ? 'general' : 'sample',
          ...(!general && { target: scenario.target }) })
      }
      const match = /^\/investigations\/([a-f0-9-]+)(\/turn|\/evidence\/replicas)?$/.exec(req.url)
      const entry = match && conversations.get(match[1])
      if (!entry || entry.owner !== owner) return send({}, 404)
      const { expires, general, messages } = entry
      if (req.method === 'GET' && !match[2]) return reply({ expires })
      if (req.method === 'GET' && !general && match[2] === '/evidence/replicas') {
        return reply({ expires, source: 'Synthetic Deployment web', desired: 3, available: 1 })
      }
      if (req.method !== 'POST' || match[2] !== '/turn') return send({}, 404)
      if ((!messages.length && body.decision !== entry.decision) || body.consent !== true
        || typeof body.question !== 'string' || !body.question.trim() || body.question.length > 500 || messages.length >= 20) {
        return send({}, 400)
      }
      const relevant = !general && /replica|deploy|ready|available|troubleshoot|rollout|pod|verfüg|replik/i.test(body.question)
      // An unavailable catalog must never make the conversation unavailable.
      const suggestion = relevant ? await skills.catalog().then(catalog => catalog.definition.id, () => undefined) : undefined
      messages.push({ question: body.question, kind: general ? 'guidance' : 'interpretation', suggestion,
        text: general ? 'Local simulation. A Deployment can report progress and availability separately.'
          : relevant ? 'Local simulation. The replica count is below target. Check rollout progress before inferring a cause.'
            : 'Local simulation. This example only covers replica availability. Try asking about the rollout.' })
      return reply({ id: match[1], expires, messages, ...(!general && { observation: {
        text: '1 of 3 replicas available.', qualification: 'Synthetic example', citations: ['replicas'],
      } }) })
    } catch { send({}, 400) }
  }
}
