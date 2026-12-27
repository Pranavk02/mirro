// Public entry point: serves the web build, proxies /api to the API and /sync WebSockets to the sync servers.
import { createServer, request, type IncomingMessage } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'
import { gzipSync } from 'node:zlib'

const PORT = Number(process.env.PORT ?? 3000)
const API = new URL(process.env.API_URL ?? 'http://127.0.0.1:4000')
const SYNC = (process.env.SYNC_URLS ?? 'http://127.0.0.1:4100').split(',').map(u => new URL(u))
const DIST = process.env.DIST ?? new URL('../dist', import.meta.url).pathname
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json', '.webmanifest': 'application/manifest+json' }
const cache = new Map<string, { raw: Buffer; gz: Buffer; type: string }>()
async function asset(path: string) {
  let a = cache.get(path)
  if (!a) {
    const raw = await readFile(join(DIST, path))
    a = { raw, gz: gzipSync(raw), type: TYPES[extname(path)] ?? 'application/octet-stream' }
    cache.set(path, a)
  }
  return a
}
const forwarded = (req: IncomingMessage) => ({ ...req.headers, 'x-forwarded-for': (process.env.TRUST_PROXY === '1' && req.headers['x-forwarded-for']) || req.socket.remoteAddress })

const server = createServer(async (req, res) => {
  const path = decodeURI((req.url ?? '/').split('?')[0]!.replace(/%(?![\da-f]{2})/gi, '%25'))
  if (path.startsWith('/api/')) {
    const up = request({ host: API.hostname, port: API.port, path: req.url, method: req.method, headers: forwarded(req) as any }, r => { res.writeHead(r.statusCode!, r.headers); r.pipe(res) })
    up.on('error', () => { if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' }); res.end('{"error":"The API is restarting. Try again."}') })
    req.pipe(up)
    return
  }
  const file = normalize(path).replace(/^([/\\]|\.\.)+/, '')
  let a, hashed = false
  try { a = await asset(file || 'index.html'); hashed = file.startsWith('assets/') }
  catch {
    if (extname(file)) { res.writeHead(404); return res.end('Not found') }
    try { a = await asset('index.html') } catch { res.writeHead(500); return res.end('Run `npm run build` first') } // client-side routes
  }
  const gz = /gzip/.test(req.headers['accept-encoding'] ?? '')
  res.writeHead(200, {
    'content-type': a.type, vary: 'accept-encoding', ...(gz ? { 'content-encoding': 'gzip' } : {}),
    'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
  })
  res.end(gz ? a.gz : a.raw)
})

let turn = 0
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {})
  if (!req.url?.startsWith('/sync/')) return socket.destroy()
  const start = turn++ // round robin: people on one board land on different instances
  const attempt = (i: number) => {
    if (i >= SYNC.length) return socket.destroy()
    const t = SYNC[(start + i) % SYNC.length]!
    const up = request({ host: t.hostname, port: t.port, path: req.url, headers: forwarded(req) as any })
    up.on('upgrade', (r, us, uh) => {
      us.on('error', () => socket.destroy()); us.on('close', () => socket.destroy()); socket.on('close', () => us.destroy())
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(r.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`)
      if (uh.length) socket.write(uh)
      if (head.length) us.write(head)
      us.pipe(socket).pipe(us)
    })
    up.on('response', () => socket.destroy())
    up.on('error', () => attempt(i + 1))
    up.end()
  }
  attempt(0)
})
server.listen(PORT, () => console.log(`mirro on http://localhost:${PORT}`))
