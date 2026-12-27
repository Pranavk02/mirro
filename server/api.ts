// HTTP API: accounts, workspaces, boards, sharing, comments, notifications, versions, AI jobs.
// Board content is never written here. Object endpoints validate, authorise and forward to the sync server.
import { serve } from '@hono/node-server'
import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { newId, TYPES, type Obj } from '../shared/board.ts'
import { TEMPLATES, type TemplateId } from '../shared/templates.ts'
import {
  atLeast, boardRole, checkPass, db, emit, endSession, env, hashPass, migrate, newSession, onShutdown, q, redis,
  secretToken, syncOp, tx, userFor, type BoardEvent, type Role, type User,
} from './lib.ts'

const PORT = Number(process.env.API_PORT ?? 4000)
const pub = redis()
const app = new Hono<{ Variables: { user: User; token: string } }>()
type C = Context<{ Variables: { user: User; token: string } }>
const fail = (status: 400 | 401 | 403 | 404 | 409 | 429 | 503, message: string): never => { throw new HTTPException(status, { message }) }

app.onError((e, c) => {
  if (e instanceof HTTPException) return c.json({ error: e.message }, e.status)
  if (e instanceof z.ZodError) return c.json({ error: e.issues.map(i => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') }, 400)
  console.error(c.req.method, c.req.path, e)
  return c.json({ error: 'Something went wrong on our side. Try again.' }, 500)
})
app.notFound(c => c.json({ error: 'Not found' }, 404))

async function body<T extends z.ZodType>(c: C, schema: T): Promise<z.infer<T>> {
  if (Number(c.req.header('content-length') ?? 0) > 1_000_000) fail(400, 'Body too large')
  return schema.parse(await c.req.json().catch(() => fail(400, 'Body must be JSON')))
}
async function limit(key: string, max: number, seconds: number) {
  const n = await pub.incr(`rl:${key}`)
  if (n === 1) await pub.expire(`rl:${key}`, seconds)
  if (n > max) fail(429, 'Too many attempts. Wait a few minutes and try again.')
}
const send = (board: string, e: BoardEvent) => emit(pub, board, e)
async function access(c: C, min: Role) {
  const id = c.req.param('id')!, role = await boardRole(id, c.get('user').id)
  if (!role) {
    if (!(await q('SELECT 1 FROM boards WHERE id=$1', [id])).length) fail(404, 'Board not found')
    fail(403, 'You do not have access to this board')
  }
  if (!atLeast(role, min)) fail(403, `This needs the ${min} role. You are a ${role}.`)
  return { id, role: role!, user: c.get('user') }
}

// ---- Public endpoints ----
const name = z.string().trim().min(1).max(60)
const email = z.string().trim().toLowerCase().pipe(z.email().max(200))
const password = z.string().min(8, 'Use at least 8 characters').max(200)
const memberRole = z.enum(['editor', 'commenter', 'viewer'])
const ip = (c: C) => (c.req.header('x-forwarded-for') ?? 'local').split(',').pop()!.trim()

async function createUser(u: { name: string; email?: string; pass?: string }) {
  const id = newId(), ws = newId()
  await tx(async t => {
    await t.query('INSERT INTO users (id,email,name,pass) VALUES ($1,$2,$3,$4)', [id, u.email ?? null, u.name, u.pass ?? null])
    if (u.email) {
      await t.query('INSERT INTO workspaces (id,name) VALUES ($1,$2)', [ws, `${u.name}'s workspace`])
      await t.query(`INSERT INTO workspace_members VALUES ($1,$2,'owner')`, [ws, id])
    }
  })
  return { id, name: u.name, email: u.email ?? null }
}

app.get('/api/health', async c => { await q('SELECT 1'); return c.json({ ok: true, ai: aiReady(), eval_hooks: env.evalHooks }) })
// AI_ENABLED=1 covers sign-ins the SDK finds by itself, such as an `ant auth login` profile.
const aiReady = () => env.aiStub || process.env.AI_ENABLED === '1' || !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN)

app.post('/api/auth/signup', async c => {
  const b = await body(c, z.object({ name, email, password }))
  await limit(`signup:${ip(c)}`, 30, 3600)
  const user = await createUser({ name: b.name, email: b.email, pass: await hashPass(b.password) })
    .catch(e => e.code === '23505' ? fail(409, 'That email already has an account. Sign in instead.') : Promise.reject(e))
  return c.json({ token: await newSession(user.id), user })
})
app.post('/api/auth/login', async c => {
  const b = await body(c, z.object({ email, password: z.string().max(200) }))
  await limit(`login:${ip(c)}:${b.email}`, 10, 600)
  const u = (await q('SELECT id,name,email,pass FROM users WHERE email=$1', [b.email]))[0]
  if (!u?.pass || !(await checkPass(b.password, u.pass))) return fail(401, 'Wrong email or password')
  return c.json({ token: await newSession(u.id), user: { id: u.id, name: u.name, email: u.email } })
})

const linkInfo = async (t: string) => (await q<{ board_id: string; role: Role; title: string }>(
  'SELECT l.board_id,l.role,b.title FROM share_links l JOIN boards b ON b.id=l.board_id WHERE l.token=$1', [t]))[0] ?? fail(404, 'This link is no longer active')
app.get('/api/share/:token', async c => { const l = await linkInfo(c.req.param('token')); return c.json({ title: l.title, role: l.role }) })
app.post('/api/share/:token/join', async c => {
  const l = await linkInfo(c.req.param('token'))
  let user = await userFor(bearer(c)), token: string | undefined
  if (!user) {
    await limit(`guest:${ip(c)}`, 60, 3600)
    user = await createUser({ name: (await body(c, z.object({ name }))).name })
    token = await newSession(user.id)
  }
  // A link never lowers a role someone already has.
  if (!atLeast(await boardRole(l.board_id, user.id), l.role))
    await q('INSERT INTO board_members VALUES ($1,$2,$3) ON CONFLICT (board_id,user_id) DO UPDATE SET role=excluded.role', [l.board_id, user.id, l.role])
  await send(l.board_id, { t: 'members' })
  return c.json({ board_id: l.board_id, token, user })
})

if (env.evalHooks) app.post('/api/eval/session', async c => {
  const board = newId(), ws = newId(), out: Record<string, string> = { board_id: board }
  await q('INSERT INTO workspaces (id,name) VALUES ($1,$2)', [ws, 'Eval workspace'])
  await q('INSERT INTO boards (id,workspace_id,title) VALUES ($1,$2,$3)', [board, ws, 'Eval board'])
  for (const role of ['owner', 'editor', 'commenter', 'viewer'] as const) {
    const u = await createUser({ name: `Eval ${role}` })
    await q('INSERT INTO board_members VALUES ($1,$2,$3)', [board, u.id, role])
    if (role === 'owner') await q('INSERT INTO workspace_members VALUES ($1,$2,$3)', [ws, u.id, role])
    out[`${role}_token`] = await newSession(u.id)
  }
  return c.json(out)
})

// ---- Everything below needs a session ----
const bearer = (c: C) => /^Bearer (.+)$/i.exec(c.req.header('authorization') ?? '')?.[1]
app.use('/api/*', async (c, next) => {
  const token = bearer(c), user = await userFor(token)
  if (!user) return c.json({ error: 'Sign in first' }, 401)
  c.set('user', user); c.set('token', token!)
  await next()
})
app.get('/api/me', c => c.json({ user: c.get('user') }))
app.post('/api/auth/logout', async c => { await endSession(c.get('token')); return c.json({ ok: true }) })

// ---- Workspaces ----
async function wsRole(c: C, min: Role) {
  const id = c.req.param('id')!
  const role = (await q<{ role: Role }>('SELECT role FROM workspace_members WHERE workspace_id=$1 AND user_id=$2', [id, c.get('user').id]))[0]?.role
  if (!atLeast(role, min)) fail(403, 'You do not have access to do that in this workspace')
  return id
}
app.get('/api/home', async c => {
  const me = c.get('user').id
  const [workspaces, boards] = await Promise.all([
    q('SELECT w.id,w.name,m.role FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id WHERE m.user_id=$1 ORDER BY w.created_at', [me]),
    q(`SELECT b.id,b.title,b.updated_at,b.workspace_id,wm.role AS ws_role,bm.role AS board_role FROM boards b
       LEFT JOIN workspace_members wm ON wm.workspace_id=b.workspace_id AND wm.user_id=$1
       LEFT JOIN board_members bm ON bm.board_id=b.id AND bm.user_id=$1
       WHERE wm.user_id IS NOT NULL OR bm.user_id IS NOT NULL ORDER BY b.updated_at DESC LIMIT 500`, [me]),
  ])
  return c.json({ workspaces, boards })
})
app.post('/api/workspaces', async c => {
  const b = await body(c, z.object({ name })), id = newId()
  await tx(async t => {
    await t.query('INSERT INTO workspaces (id,name) VALUES ($1,$2)', [id, b.name])
    await t.query(`INSERT INTO workspace_members VALUES ($1,$2,'owner')`, [id, c.get('user').id])
  })
  return c.json({ id })
})
app.get('/api/workspaces/:id/members', async c => {
  const id = await wsRole(c, 'viewer')
  return c.json({ members: await q('SELECT u.id,u.name,u.email,m.role FROM workspace_members m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=$1 ORDER BY u.name', [id]) })
})
const findUser = async (mail: string) => (await q('SELECT id FROM users WHERE email=$1', [mail]))[0]?.id as string | undefined
  ?? fail(404, 'No account uses that email. Send them a share link instead.')
const kickWs = async (ws: string, user: string) => { for (const b of await q('SELECT id FROM boards WHERE workspace_id=$1', [ws])) await send(b.id, { t: 'kick', user }) }
app.post('/api/workspaces/:id/members', async c => {
  const id = await wsRole(c, 'owner'), b = await body(c, z.object({ email, role: memberRole })), u = await findUser(b.email)
  if (u === c.get('user').id) fail(400, 'You are the owner')
  await q('INSERT INTO workspace_members VALUES ($1,$2,$3) ON CONFLICT (workspace_id,user_id) DO UPDATE SET role=excluded.role', [id, u, b.role])
  await kickWs(id, u)
  return c.json({ ok: true })
})
app.delete('/api/workspaces/:id/members/:user', async c => {
  const id = await wsRole(c, 'owner'), u = c.req.param('user')
  if (u === c.get('user').id) fail(400, 'An owner cannot leave their own workspace')
  await q('DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2', [id, u])
  await kickWs(id, u)
  return c.json({ ok: true })
})

// ---- Boards ----
app.post('/api/boards', async c => {
  const b = await body(c, z.object({ workspace_id: z.string(), title: z.string().trim().min(1).max(120), template: z.enum(Object.keys(TEMPLATES) as [TemplateId]).optional() }))
  const role = (await q('SELECT role FROM workspace_members WHERE workspace_id=$1 AND user_id=$2', [b.workspace_id, c.get('user').id]))[0]?.role
  if (!atLeast(role, 'editor')) fail(403, 'You need the editor role in this workspace to create boards')
  const id = newId()
  await q('INSERT INTO boards (id,workspace_id,title) VALUES ($1,$2,$3)', [id, b.workspace_id, b.title])
  if (b.template) await syncOp(id, 'create', { objects: TEMPLATES[b.template].build() })
  return c.json({ id })
})
app.get('/api/boards/:id', async c => {
  const { id, role, user } = await access(c, 'viewer')
  const b = (await q('SELECT id,title,workspace_id FROM boards WHERE id=$1', [id]))[0]
  return c.json({ board: b, role, user, ai: aiReady() })
})
app.patch('/api/boards/:id', async c => {
  const { id } = await access(c, 'editor'), b = await body(c, z.object({ title: z.string().trim().min(1).max(120) }))
  await q('UPDATE boards SET title=$2 WHERE id=$1', [id, b.title])
  await send(id, { t: 'title', title: b.title })
  return c.json({ ok: true })
})
app.delete('/api/boards/:id', async c => {
  const { id } = await access(c, 'owner')
  await q('DELETE FROM boards WHERE id=$1', [id])
  await send(id, { t: 'deleted' })
  return c.json({ ok: true })
})

// ---- Members and share links ----
const members = (id: string) => q<{ id: string; name: string; email: string | null; board_role: Role | null; ws_role: Role | null }>(`
  SELECT u.id,u.name,u.email,bm.role AS board_role,wm.role AS ws_role FROM boards b
  JOIN users u ON u.id IN (SELECT user_id FROM board_members WHERE board_id=b.id UNION SELECT user_id FROM workspace_members WHERE workspace_id=b.workspace_id)
  LEFT JOIN board_members bm ON bm.board_id=b.id AND bm.user_id=u.id
  LEFT JOIN workspace_members wm ON wm.workspace_id=b.workspace_id AND wm.user_id=u.id
  WHERE b.id=$1 ORDER BY u.name`, [id])
app.get('/api/boards/:id/members', async c => {
  const { id, role } = await access(c, 'viewer')
  const list = await members(id)
  return c.json({ members: list.map(m => ({ ...m, email: role === 'owner' ? m.email : null })) })
})
app.put('/api/boards/:id/members', async c => {
  const { id, user } = await access(c, 'owner')
  const b = await body(c, z.object({ email: email.optional(), user_id: z.string().optional(), role: memberRole.nullable() }))
  const u = b.user_id ?? (b.email ? await findUser(b.email) : fail(400, 'Give an email or a user_id'))
  if (u === user.id) fail(400, 'You cannot change your own role')
  if (b.user_id && !(await q('SELECT 1 FROM users WHERE id=$1', [u])).length) fail(404, 'No such user')
  if (b.role) await q('INSERT INTO board_members VALUES ($1,$2,$3) ON CONFLICT (board_id,user_id) DO UPDATE SET role=excluded.role', [id, u, b.role])
  else await q('DELETE FROM board_members WHERE board_id=$1 AND user_id=$2', [id, u])
  await send(id, { t: 'kick', user: u }) // their socket reconnects with the new role
  await send(id, { t: 'members' })
  return c.json({ ok: true })
})
app.get('/api/boards/:id/links', async c => {
  const { id } = await access(c, 'owner')
  return c.json({ links: await q('SELECT token,role FROM share_links WHERE board_id=$1 ORDER BY created_at', [id]) })
})
app.post('/api/boards/:id/links', async c => {
  const { id } = await access(c, 'owner'), b = await body(c, z.object({ role: memberRole })), token = secretToken()
  await q('INSERT INTO share_links (token,board_id,role) VALUES ($1,$2,$3)', [token, id, b.role])
  return c.json({ token, role: b.role })
})
app.delete('/api/boards/:id/links/:token', async c => {
  const { id } = await access(c, 'owner')
  await q('DELETE FROM share_links WHERE board_id=$1 AND token=$2', [id, c.req.param('token')])
  return c.json({ ok: true })
})

// ---- Objects (same CRDT as the canvas, through the sync server) ----
const coord = z.number().min(-1e7).max(1e7)
const fields = {
  x: coord, y: coord, w: coord, h: coord, z: z.number(), text: z.string().max(20_000),
  color: z.string().max(40), from: z.string().max(80), to: z.string().max(80),
}
const Create = z.object({ type: z.enum(TYPES), ...fields }).partial().required({ type: true })
const Patch = z.object(fields).partial()
app.get('/api/boards/:id/objects', async c => {
  const { id } = await access(c, 'viewer')
  return c.json(await syncOp<{ objects: Obj[] }>(id, 'list'))
})
app.post('/api/boards/:id/objects', async c => {
  const { id } = await access(c, 'editor'), b = await body(c, Create), obj = newId()
  await syncOp(id, 'create', { objects: [{ ...b, id: obj }] })
  return c.json({ id: obj })
})
app.patch('/api/boards/:id/objects/:obj', async c => {
  const { id } = await access(c, 'editor'), b = await body(c, Patch), obj = c.req.param('obj')
  if (!(await syncOp(id, 'patch', { id: obj, fields: b })).ok) fail(404, 'Object not found')
  return c.json({ id: obj })
})
app.delete('/api/boards/:id/objects/:obj', async c => {
  const { id } = await access(c, 'editor')
  await syncOp(id, 'delete', { ids: [c.req.param('obj')] })
  return c.json({ ok: true })
})

// ---- Version history ----
app.get('/api/boards/:id/versions', async c => {
  const { id } = await access(c, 'viewer')
  return c.json({ versions: await q('SELECT id,name,by_name,objects,created_at FROM versions WHERE board_id=$1 ORDER BY id DESC LIMIT 200', [id]) })
})
app.post('/api/boards/:id/versions', async c => {
  const { id, user } = await access(c, 'editor'), b = await body(c, z.object({ name: z.string().trim().min(1).max(80) }))
  await syncOp(id, 'version', { name: b.name, by: user.name })
  await send(id, { t: 'versions' })
  return c.json({ ok: true })
})
app.post('/api/boards/:id/versions/:v/restore', async c => {
  const { id, user } = await access(c, 'editor'), v = Number(c.req.param('v'))
  if (!Number.isSafeInteger(v)) fail(404, 'Version not found')
  const r = await syncOp(id, 'restore', { version: v, by: user.name })
  if (!r.ok) fail(404, 'Version not found')
  await send(id, { t: 'versions' })
  return c.json(r)
})

// ---- Comments, mentions, notifications ----
app.get('/api/boards/:id/comments', async c => {
  const { id } = await access(c, 'viewer')
  return c.json({ comments: await q('SELECT id,object_id,parent_id,author_id,author_name,body,resolved,created_at FROM comments WHERE board_id=$1 ORDER BY created_at,id', [id]) })
})
app.post('/api/boards/:id/comments', async c => {
  const { id, user } = await access(c, 'commenter')
  const b = await body(c, z.object({ body: z.string().trim().min(1).max(4000), object_id: z.string().max(80).nullish(), parent_id: z.string().nullish() }))
  const thread = new Set<string>()
  if (b.parent_id) {
    const p = (await q('SELECT object_id,parent_id FROM comments WHERE id=$1 AND board_id=$2', [b.parent_id, id]))[0] ?? fail(404, 'Thread not found')
    if (p.parent_id) fail(400, 'Reply to the first comment of a thread')
    b.object_id = p.object_id
    for (const r of await q('SELECT DISTINCT author_id FROM comments WHERE (id=$1 OR parent_id=$1) AND author_id IS NOT NULL', [b.parent_id])) thread.add(r.author_id)
  }
  const cid = newId(), low = b.body.toLowerCase()
  const people = await members(id)
  const mentioned = new Set(people.filter(m => new RegExp(`@${m.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u').test(low)).map(m => m.id))
  for (const u of thread) if (!people.some(p => p.id === u)) thread.delete(u) // no longer on the board
  const notify = [...new Set([...mentioned, ...thread])].filter(u => u !== user.id)
  await tx(async t => {
    await t.query('INSERT INTO comments (id,board_id,object_id,parent_id,author_id,author_name,body) VALUES ($1,$2,$3,$4,$5,$6,$7)', [cid, id, b.object_id ?? null, b.parent_id ?? null, user.id, user.name, b.body])
    for (const u of notify) await t.query('INSERT INTO notifications (user_id,board_id,comment_id,kind) VALUES ($1,$2,$3,$4)', [u, id, cid, mentioned.has(u) ? 'mention' : 'reply'])
  })
  await send(id, { t: 'comments' })
  if (notify.length) await send(id, { t: 'notify', users: notify })
  return c.json({ id: cid, notified: notify.length })
})
app.patch('/api/boards/:id/comments/:cid', async c => {
  const { id } = await access(c, 'commenter'), b = await body(c, z.object({ resolved: z.boolean() }))
  await q('UPDATE comments SET resolved=$3 WHERE id=$1 AND board_id=$2 AND parent_id IS NULL', [c.req.param('cid'), id, b.resolved])
  await send(id, { t: 'comments' })
  return c.json({ ok: true })
})
app.delete('/api/boards/:id/comments/:cid', async c => {
  const { id, role, user } = await access(c, 'commenter')
  const r = await q('DELETE FROM comments WHERE id=$1 AND board_id=$2 AND (author_id=$3 OR $4) RETURNING id', [c.req.param('cid'), id, user.id, role === 'owner'])
  if (!r.length) fail(403, 'Only the author or an owner can delete a comment')
  await send(id, { t: 'comments' })
  return c.json({ ok: true })
})
app.get('/api/notifications', async c => c.json({
  notifications: await q(`SELECT n.id,n.kind,n.read,n.created_at,n.board_id,b.title,c.id AS comment_id,c.object_id,c.author_name,left(c.body,200) AS body
    FROM notifications n JOIN boards b ON b.id=n.board_id JOIN comments c ON c.id=n.comment_id WHERE n.user_id=$1 ORDER BY n.id DESC LIMIT 50`, [c.get('user').id]),
}))
app.post('/api/notifications/read', async c => { await q('UPDATE notifications SET read=true WHERE user_id=$1 AND NOT read', [c.get('user').id]); return c.json({ ok: true }) })

// ---- AI jobs: queued here, run by the worker ----
const Job = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('cluster'), ids: z.array(z.string()).max(500).default([]) }),
  z.object({ kind: z.literal('diagram'), prompt: z.string().trim().min(3).max(4000), at: z.object({ x: coord, y: coord }).optional() }),
  z.object({ kind: z.literal('summary') }),
  z.object({ kind: z.literal('critique') }),
])
const JOB = 'id,kind,status,stage,progress,result,error,user_id,user_name,created_at'
app.post('/api/boards/:id/ai', async c => {
  const { id, user } = await access(c, 'editor'), b = await body(c, Job)
  if (!aiReady()) fail(503, 'AI is not set up on this server: ANTHROPIC_API_KEY is missing')
  const n = (await q(`SELECT count(*) FILTER (WHERE user_id=$1 AND created_at>now()-interval '1 hour') AS mine, count(*) AS day FROM jobs WHERE created_at>now()-interval '1 day'`, [user.id]))[0]
  if (n.mine >= 40 || n.day >= env.aiDaily) fail(429, 'The AI limit for now is used up. Try again later.')
  const job = (await q(`INSERT INTO jobs (id,board_id,user_id,user_name,kind,input) VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${JOB}`, [newId(), id, user.id, user.name, b.kind, JSON.stringify(b)]))[0]
  await send(id, { t: 'job', job })
  return c.json({ job })
})
app.get('/api/boards/:id/ai', async c => {
  const { id } = await access(c, 'viewer')
  return c.json({ jobs: await q(`SELECT ${JOB} FROM jobs WHERE board_id=$1 ORDER BY created_at DESC LIMIT 20`, [id]) })
})

await migrate()
const server = serve({ fetch: app.fetch, port: PORT }, () => console.log(`api on ${PORT}${env.evalHooks ? ' (eval hooks on)' : ''}`))
onShutdown(async () => { server.close(); pub.disconnect(); await db.end() })
