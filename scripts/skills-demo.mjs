// Local Console composition. No .env files, live adapters, dev proxies or production routes.
import react from '@vitejs/plugin-react'
import { createServer } from 'vite'
import { skillsHttp } from '../bff/skills/http.mjs'
import { createSkills } from '../bff/skills/governance.ts'
import { fixtureDependencies } from '../bff/skills/fixture.mjs'

if (Object.keys(process.env).some(key => key.startsWith('VITE_'))) throw new Error('Use a clean fixture environment without VITE_ overrides.')
const service = await createSkills(fixtureDependencies())
const server = await createServer({
  configFile: false, envFile: false, mode: 'skills-local',
  server: { host: '127.0.0.1', port: 5291, strictPort: true, cors: false },
  plugins: [react(), {
    name: 'skills-fixture',
    configureServer({ middlewares }) {
      middlewares.use('/api/console/v0/skills', skillsHttp(() => service))
      middlewares.use('/api', (_req, res) => { res.writeHead(404).end() })
    },
  }],
})
await server.listen()
server.printUrls()
