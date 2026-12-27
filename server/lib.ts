// Shared by every service: config, Postgres, Redis, sessions, roles.
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import pg from 'pg'
import { Redis } from 'ioredis'

const need = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is not set`); return v }
export const env = {
  db: need('DATABASE_URL'), redis: need('REDIS_URL'), secret: need('INTERNAL_SECRET'),
  syncUrls: (process.env.SYNC_URLS ?? 'http://127.0.0.1:4100').split(','),
  evalHooks: process.env.EVAL_HOOKS === '1',
  aiStub: process.env.AI_STUB === '1',
  aiModel: process.env.AI_MODEL ?? 'claude-opus-5-6',
  aiDaily: Number(process.env.AI_DAILY_LIMIT ?? 300),
}

pg.types.setTypeParser(20, Number) // bigint ids stay far below 2^53
export const db = new pg.Pool({
  connectionString: env.db, max: Number(process.env.DB_POOL ?? 8),
  ssl: process.env.DB_SSL === '1' ? { rejectUnauthorized: process.env.DB_SSL_NO_VERIFY !== '1' } : undefined,
})
db.on('error', e => console.error('pg', e.message))
export const q = async <T = any>(sql: string, args: unknown[] = []): Promise<T[]> => (await db.query(sql, args)).rows as T[]
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db.connect()
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r }
  catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e }
  finally { c.release() }
}

export function redis() {
  const r = new Redis(env.redis, { maxRetriesPerRequest: null })
  r.on('error', e => console.error('redis', e.message))
  return r
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (id text PRIMARY KEY, email text UNIQUE, name text NOT NULL, pass text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS sessions (hash text PRIMARY KEY, user_id text NOT NULL REFERENCES users ON DELETE CASCADE, expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS workspaces (id text PRIMARY KEY, name text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS workspace_members (workspace_id text REFERENCES workspaces ON DELETE CASCADE, user_id text REFERENCES users ON DELETE CASCADE, role text NOT NULL, PRIMARY KEY (workspace_id, user_id));
CREATE INDEX IF NOT EXISTS wm_user ON workspace_members (user_id);
CREATE TABLE IF NOT EXISTS boards (id text PRIMARY KEY, workspace_id text NOT NULL REFERENCES workspaces ON DELETE CASCADE, title text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS boards_ws ON boards (workspace_id);
CREATE TABLE IF NOT EXISTS board_members (board_id text REFERENCES boards ON DELETE CASCADE, user_id text REFERENCES users ON DELETE CASCADE, role text NOT NULL, PRIMARY KEY (board_id, user_id));
CREATE INDEX IF NOT EXISTS bm_user ON board_members (user_id);
CREATE TABLE IF NOT EXISTS share_links (token text PRIMARY KEY, board_id text NOT NULL REFERENCES boards ON DELETE CASCADE, role text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS updates (id bigserial PRIMARY KEY, board_id text NOT NULL REFERENCES boards ON DELETE CASCADE, data bytea NOT NULL);
CREATE INDEX IF NOT EXISTS updates_board ON updates (board_id, id);
CREATE TABLE IF NOT EXISTS snapshots (board_id text PRIMARY KEY REFERENCES boards ON DELETE CASCADE, data bytea NOT NULL, at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS versions (id bigserial PRIMARY KEY, board_id text NOT NULL REFERENCES boards ON DELETE CASCADE, name text, by_name text, objects int NOT NULL, data bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS versions_board ON versions (board_id, id);
CREATE TABLE IF NOT EXISTS comments (id text PRIMARY KEY, board_id text NOT NULL REFERENCES boards ON DELETE CASCADE, object_id text, parent_id text REFERENCES comments ON DELETE CASCADE, author_id text REFERENCES users ON DELETE SET NULL, author_name text NOT NULL, body text NOT NULL, resolved boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS comments_board ON comments (board_id, created_at);
CREATE TABLE IF NOT EXISTS notifications (id bigserial PRIMARY KEY, user_id text NOT NULL REFERENCES users ON DELETE CASCADE, board_id text NOT NULL REFERENCES boards ON DELETE CASCADE, comment_id text NOT NULL REFERENCES comments ON DELETE CASCADE, kind text NOT NULL, read boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS notif_user ON notifications (user_id, id);
CREATE TABLE IF NOT EXISTS jobs (id text PRIMARY KEY, board_id text NOT NULL REFERENCES boards ON DELETE CASCADE, user_id text NOT NULL REFERENCES users ON DELETE CASCADE, user_name text NOT NULL, kind text NOT NULL, input jsonb NOT NULL, status text NOT NULL DEFAULT 'queued', stage text NOT NULL DEFAULT 'Queued', progress int NOT NULL DEFAULT 0, attempts int NOT NULL DEFAULT 0, result jsonb, error text, beat_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS jobs_open ON jobs (created_at) WHERE status IN ('queued','running');
CREATE INDEX IF NOT EXISTS jobs_board ON jobs (board_id, created_at);
`
export const migrate = () => tx(async c => { await c.query('SELECT pg_advisory_xact_lock(7201)'); await c.query(SCHEMA) })

// ---- Passwords and sessions ----
const kdf = promisify(scrypt) as (p: string, s: Buffer, n: number) => Promise<Buffer>
export async function hashPass(p: string) { const s = randomBytes(16); return `${s.toString('hex')}:${(await kdf(p, s, 32)).toString('hex')}` }
export async function checkPass(p: string, stored: string) {
  const [s, h] = stored.split(':')
  return timingSafeEqual(await kdf(p, Buffer.from(s!, 'hex'), 32), Buffer.from(h!, 'hex'))
}
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
export const secretToken = () => randomBytes(24).toString('base64url')
export async function newSession(userId: string) {
  const t = secretToken()
  await q(`INSERT INTO sessions VALUES ($1,$2,now()+interval '30 days')`, [sha(t), userId])
  return t
}
export const endSession = (t: string) => q('DELETE FROM sessions WHERE hash=$1', [sha(t)])
export type User = { id: string; name: string; email: string | null }
export async function userFor(token: string | undefined): Promise<User | undefined> {
  if (!token) return
  return (await q<User>('SELECT u.id,u.name,u.email FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.hash=$1 AND s.expires_at>now()', [sha(token)]))[0]
}
export function sameSecret(a: string | undefined) {
  return !!a && timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(env.secret)))
}

// ---- Roles ----
export const ROLES = ['viewer', 'commenter', 'editor', 'owner'] as const
export type Role = (typeof ROLES)[number]
export const atLeast = (r: Role | undefined, min: Role) => !!r && ROLES.indexOf(r) >= ROLES.indexOf(min)
/** The stronger of a user's board role and workspace role. */
export async function boardRole(boardId: string, userId: string): Promise<Role | undefined> {
  const rows = await q<{ role: Role }>(`SELECT role FROM board_members WHERE board_id=$1 AND user_id=$2
    UNION ALL SELECT m.role FROM boards b JOIN workspace_members m USING (workspace_id) WHERE b.id=$1 AND m.user_id=$2`, [boardId, userId])
  return rows.map(r => r.role).sort((a, b) => ROLES.indexOf(b) - ROLES.indexOf(a))[0]
}

// ---- Board channel (Redis pub/sub): [kind][16-byte sender][payload] ----
export const CH = { update: 0, awareness: 1, event: 2, whoIsHere: 3 } as const
export type BoardEvent =
  | { t: 'kick'; user: string } | { t: 'deleted' } | { t: 'comments' } | { t: 'notify'; users: string[] }
  | { t: 'members' } | { t: 'versions' } | { t: 'title'; title: string } | { t: 'job'; job: unknown }
export const channel = (boardId: string) => `board:${boardId}`
export const pack = (kind: number, sender: Uint8Array, data: Uint8Array) => Buffer.concat([Buffer.from([kind]), sender, data])
const NOBODY = new Uint8Array(16)
export const emit = (r: Redis, boardId: string, e: BoardEvent) => r.publish(channel(boardId), pack(CH.event, NOBODY, Buffer.from(JSON.stringify(e))))

/** Call a sync server. Each board prefers one instance and fails over to the others. */
export async function syncOp<T = any>(boardId: string, op: string, body: object = {}): Promise<T> {
  const start = parseInt(sha(boardId).slice(0, 6), 16)
  let last: unknown
  for (let i = 0; i < env.syncUrls.length; i++) {
    const url = env.syncUrls[(start + i) % env.syncUrls.length]
    try {
      const r = await fetch(`${url}/internal/boards/${encodeURIComponent(boardId)}/${op}`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-secret': env.secret },
        body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
      })
      if (r.ok) return await r.json() as T
      last = new Error(`sync ${op}: ${r.status}`)
    } catch (e) { last = e }
  }
  throw last
}
export function onShutdown(fn: () => Promise<unknown>) {
  let once = false
  for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => {
    if (once) return
    once = true
    setTimeout(() => process.exit(1), 9000).unref()
    fn().catch(console.error).finally(() => process.exit(0))
  })
}
