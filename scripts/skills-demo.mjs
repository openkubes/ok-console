// Local Console composition. No .env files, live adapters, dev proxies or production routes.
import { randomBytes } from 'node:crypto'
import { injectInstallation, INSTALLATION_SCHEMA } from '../bff/installation.mjs'
import { fixtureHub } from './skills-hub-fixture.mjs'
import react from '@vitejs/plugin-react'
import { createServer } from 'vite'
import { skillsHttp } from '../bff/skills/http.mjs'
import { createSkills } from '../bff/skills/governance.ts'
import { fixtureDependencies } from '../bff/skills/fixture.mjs'

if (Object.keys(process.env).some(key => key.startsWith('VITE_'))) throw new Error('Use a clean fixture environment without VITE_ overrides.')
const gitReplay = process.argv.includes('--git-replay')
const port = gitReplay ? 5294 : process.argv.includes('--test-port') ? 5293 : 5292
const service = gitReplay ? null : await createSkills(fixtureDependencies())
let lab
const server = await createServer({
  cacheDir: gitReplay ? 'node_modules/.vite-d2' : 'node_modules/.vite-d1-ux', configFile: false, envFile: false, mode: 'skills-local',
  server: { host: '127.0.0.1', port, strictPort: true, cors: false },
  plugins: [react(), {
    name: 'skills-fixture',
    transformIndexHtml(html, context) {
      const connected = !gitReplay && new URL(context.originalUrl ?? '/', 'http://localhost').searchParams.get('hub') === 'on'
      return injectInstallation(html, {
        schema: INSTALLATION_SCHEMA,
        deploymentPolicy: { schema: 'openkubes.console.deployment-policy/v1', policy: 'default',
          clusterLifecycle: true, ...(connected && { observedOkai: true }) },
      })
    },
    configureServer({ middlewares }) {
      middlewares.use((req, res, next) => {
        if (req.headers.accept?.includes('text/html') && !req.headers.cookie?.includes('ok270_fixture_owner=')) {
          res.setHeader('Set-Cookie', 'ok270_fixture_owner=' + randomBytes(24).toString('hex') + '; SameSite=Strict; Path=/')
        }
        next()
      })
      if (gitReplay) {
        middlewares.use((req, res, next) => req.url.startsWith('/api/console/v0/skills/')
          ? lab.handler(req, res) : next())
      } else {
        middlewares.use('/api/console/v0/skills', skillsHttp(() => service))
        middlewares.use('/api/console/v0', fixtureHub(service))
      }
      middlewares.use('/api', (_req, res) => { res.writeHead(404).end() })
    },
  }],
})
if (gitReplay) {
  const { createConsoleBffHandler } = await import('../bff/app.mjs')
  const { createRuntimeHttpHandler } = await import('../bff/runtimeHttp.mjs')
  lab = await (await import('./skills-replay.mjs')).replay()
  const apiHandler = createConsoleBffHandler({ source: lab.source, skillsHandler: lab.handler,
    authorizer: async () => ({ allowed: false }) })
  lab.handler = createRuntimeHttpHandler({ apiHandler, skills: true })
  const stop = async () => { await server.close(); await lab.close(); process.exit(0) }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}
try { await server.listen() } catch (error) {
  await lab?.close()
  throw error
}
server.printUrls()
