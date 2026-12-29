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
const service = await createSkills(fixtureDependencies())
const server = await createServer({
  cacheDir: 'node_modules/.vite-d1-ux', configFile: false, envFile: false, mode: 'skills-local',
  server: { host: '127.0.0.1', port: process.argv.includes('--test-port') ? 5293 : 5292, strictPort: true, cors: false },
  plugins: [react(), {
    name: 'skills-fixture',
    transformIndexHtml(html, context) {
      const connected = new URL(context.originalUrl ?? '/', 'http://localhost').searchParams.get('hub') === 'on'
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
      middlewares.use('/api/console/v0/skills', skillsHttp(() => service))
      middlewares.use('/api/console/v0', fixtureHub(service))
      middlewares.use('/api', (_req, res) => { res.writeHead(404).end() })
    },
  }],
})
await server.listen()
server.printUrls()
