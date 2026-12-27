// Test helper: a real Git smart-HTTP server (git http-backend as CGI) on 127.0.0.1 over a temporary bare repository.
// Used only by tests; needs the git binary on the test machine. Repositories live in a fresh mkdtemp directory.
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Catalog Test', GIT_AUTHOR_EMAIL: 'catalog@example.invalid', GIT_COMMITTER_NAME: 'Catalog Test',
  GIT_COMMITTER_EMAIL: 'catalog@example.invalid', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' }
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim()

// Creates <root>/<name>.git from a list of commits: [{ files: { path: content }, tag?, message? }]. Returns commit ids.
export function createRepository(root, name, commits) {
  const work = join(root, `${name}-work`)
  mkdirSync(work, { recursive: true })
  git(work, 'init', '-q', '-b', 'main')
  const ids = []
  for (const [index, commit] of commits.entries()) {
    for (const [path, content] of Object.entries(commit.files)) {
      mkdirSync(dirname(join(work, path)), { recursive: true })
      writeFileSync(join(work, path), content)
    }
    git(work, 'add', '-A')
    git(work, 'commit', '-q', '-m', commit.message ?? `commit ${index + 1}`)
    if (commit.tag) git(work, 'tag', '-a', commit.tag, '-m', `release ${commit.tag}`)
    ids.push(git(work, 'rev-parse', 'HEAD'))
  }
  git(root, 'clone', '-q', '--bare', work, join(root, `${name}.git`))
  return ids
}

// Starts the server. Optional basic auth ({ username, credential }) guards every request.
export async function startGitServer({ auth } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ok-catalog-git-'))
  const requests = []
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    requests.push({ method: req.method, path: url.pathname, authorization: req.headers.authorization ?? null })
    if (auth && req.headers.authorization !== `Basic ${Buffer.from(`${auth.username}:${auth.credential}`).toString('base64')}`) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' }).end()
      return
    }
    const child = spawn('git', ['http-backend'], { env: { ...gitEnv, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method, REMOTE_ADDR: '127.0.0.1',
      CONTENT_TYPE: req.headers['content-type'] ?? '', HTTP_GIT_PROTOCOL: req.headers['git-protocol'] ?? '' } })
    req.pipe(child.stdin)
    const chunks = []
    child.stdout.on('data', chunk => chunks.push(chunk))
    child.on('close', () => {
      const output = Buffer.concat(chunks)
      const split = output.indexOf('\r\n\r\n')
      const headerText = output.subarray(0, split).toString('latin1')
      const headers = {}
      let status = 200
      for (const line of headerText.split('\r\n')) {
        const [key, ...value] = line.split(':')
        if (key.toLowerCase() === 'status') status = Number.parseInt(value.join(':'), 10)
        else if (key) headers[key] = value.join(':').trim()
      }
      res.writeHead(status, headers).end(output.subarray(split + 4))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { root, requests, url: (name) => `http://127.0.0.1:${port}/${name}.git`,
    close: () => new Promise(resolve => server.close(resolve)) }
}
