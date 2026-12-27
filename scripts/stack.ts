// Runs every service. In production give it DATABASE_URL and REDIS_URL; without them it starts throwaway local ones.
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
export type Stack = { url: string; kill: (name: string) => Promise<void>; stop: () => Promise<void>; pids: () => Record<string, number | undefined> }

export async function startStack(o: { port?: number; env?: Record<string, string>; dataDir?: string; quiet?: boolean } = {}): Promise<Stack> {
  const port = o.port ?? Number(process.env.PORT ?? 3000), base = port + 1000, n = Number(o.env?.SYNC_INSTANCES ?? process.env.SYNC_INSTANCES ?? 2)
  const cleanup: (() => Promise<unknown>)[] = [], env: Record<string, string | undefined> = { ...process.env, ...o.env }
  if (!env.DATABASE_URL) {
    const { default: EmbeddedPostgres } = await import('embedded-postgres')
    const dir = o.dataDir ?? `${root}.data/pg`, fresh = !existsSync(`${dir}/PG_VERSION`)
    const pg = new EmbeddedPostgres({ databaseDir: dir, port: port + 2000, user: 'mirro', password: 'mirro', persistent: !o.dataDir, onLog: () => {}, onError: () => {} })
    if (fresh) await pg.initialise()
    await pg.start()
    if (fresh) await pg.createDatabase('mirro')
    cleanup.push(async () => { await pg.stop(); if (o.dataDir) rmSync(o.dataDir, { recursive: true, force: true }) })
    env.DATABASE_URL = `postgres://mirro:mirro@127.0.0.1:${port + 2000}/mirro`
  }
  if (!env.REDIS_URL) {
    const { RedisMemoryServer } = await import('redis-memory-server')
    const r = new RedisMemoryServer({ instance: { port: port + 3000 } })
    env.REDIS_URL = `redis://${await r.getHost()}:${await r.getPort()}`
    cleanup.push(() => r.stop())
  }
  env.INTERNAL_SECRET ||= randomBytes(24).toString('hex')
  env.API_PORT = String(base); env.API_URL = `http://127.0.0.1:${base}`; env.PORT = String(port)
  const sync = Array.from({ length: n }, (_, i) => base + 100 + i)
  env.SYNC_URLS = sync.map(p => `http://127.0.0.1:${p}`).join(',')

  const kids = new Map<string, ChildProcess>()
  let stopping = false
  const run = (name: string, file: string, extra: Record<string, string> = {}) => {
    const c = spawn(process.execPath, ['--max-old-space-size=256', `${root}server/${file}.ts`], { env: { ...env, ...extra } as NodeJS.ProcessEnv, stdio: ['ignore', o.quiet ? 'ignore' : 'inherit', 'inherit'] })
    kids.set(name, c)
    c.on('exit', code => { if (!stopping) { console.error(`${name} exited (${code}), restarting`); setTimeout(() => { if (!stopping) run(name, file, extra) }, 1000) } })
  }
  run('api', 'api'); sync.forEach((p, i) => run(`sync${i + 1}`, 'sync', { SYNC_PORT: String(p) })); run('worker', 'worker'); run('gateway', 'gateway')
  const ok = (u: string) => fetch(u).then(r => r.ok, () => false)
  for (const t = Date.now(); !(await Promise.all([ok(`http://127.0.0.1:${port}/api/health`), ...sync.map(p => ok(`http://127.0.0.1:${p}/health`))])).every(Boolean);) {
    if (Date.now() - t > 60_000) throw new Error('Services did not become healthy in 60 s')
    await new Promise(r => setTimeout(r, 150))
  }
  const gone = (c: ChildProcess) => c.exitCode !== null || c.signalCode ? Promise.resolve() : new Promise<void>(r => c.once('exit', () => r()))
  return {
    url: `http://localhost:${port}`,
    pids: () => Object.fromEntries([...kids].map(([k, c]) => [k, c.pid])),
    kill: async name => { const c = kids.get(name)!; c.kill('SIGKILL'); await gone(c) },
    stop: async () => { stopping = true; for (const c of kids.values()) c.kill('SIGTERM'); await Promise.all([...kids.values()].map(gone)); for (const f of cleanup.reverse()) await f().catch(() => {}) },
  }
}
if (import.meta.main) {
  const s = await startStack({ dataDir: process.env.DATA_DIR })
  console.log(`Mirro is ready on ${s.url}`)
  let once = false
  for (const g of ['SIGINT', 'SIGTERM'] as const) process.on(g, () => { if (!once) { once = true; void s.stop().then(() => process.exit(0)) } })
}
