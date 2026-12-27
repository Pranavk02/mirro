// Runs against the real stack: API, two sync instances, worker, Postgres and Redis.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { after, before, test } from 'node:test'
import pg from 'pg'
import { createObj, objectsOf, patchObj, readAll } from '../shared/board.ts'
import { startStack, type Stack } from '../scripts/stack.ts'
import { join, until } from './client.ts'

let s: Stack, db: pg.Client
before(async () => {
  s = await startStack({ port: 3100, quiet: true, dataDir: mkdtempSync(`${tmpdir()}/mirro-`), env: { EVAL_HOOKS: '1', AI_STUB: '1', DATABASE_URL: '', REDIS_URL: '' } })
  db = new pg.Client('postgres://mirro:mirro@127.0.0.1:5100/mirro'); await db.connect()
}, { timeout: 90_000 })
after(async () => { await db?.end(); await s?.stop() })

const call = async (m: string, p: string, token?: string, body?: unknown) => {
  const r = await fetch(`${s.url}/api${p}`, { method: m, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: r.status, body: await r.json() as any }
}
type Eval = { board_id: string; owner_token: string; editor_token: string; commenter_token: string; viewer_token: string }
const session = async () => (await call('POST', '/eval/session')).body as Eval
const list = async (e: Eval) => (await call('GET', `/boards/${e.board_id}/objects`, e.viewer_token)).body.objects as any[]
const WS = [4200, 4201].map(p => `ws://127.0.0.1:${p}`) as [string, string]

test('the eval hook returns exactly the documented fields', async () => {
  assert.deepEqual(Object.keys(await session()).sort(), ['board_id', 'commenter_token', 'editor_token', 'owner_token', 'viewer_token'])
})

test('roles are enforced for every kind of request', async () => {
  const e = await session(), b = `/boards/${e.board_id}`, obj = { type: 'sticky', x: 1, y: 2, w: 100, h: 100, text: 'hi' }
  const id = (await call('POST', `${b}/objects`, e.editor_token, obj)).body.id
  const matrix: [string, string, unknown, number[]][] = [ // expected status for owner, editor, commenter, viewer
    ['GET', `${b}/objects`, undefined, [200, 200, 200, 200]], ['POST', `${b}/objects`, obj, [200, 200, 403, 403]], ['PATCH', `${b}/objects/${id}`, { x: 5 }, [200, 200, 403, 403]],
    ['POST', `${b}/comments`, { body: 'x' }, [200, 200, 200, 403]], ['POST', `${b}/ai`, { kind: 'summary' }, [200, 200, 403, 403]], ['POST', `${b}/versions`, { name: 'v' }, [200, 200, 403, 403]],
    ['POST', `${b}/links`, { role: 'viewer' }, [200, 403, 403, 403]], ['PATCH', b, { title: 'T' }, [200, 200, 403, 403]],
  ]
  for (const [m, p, body, want] of matrix) {
    const got = await Promise.all([e.owner_token, e.editor_token, e.commenter_token, e.viewer_token].map(t => call(m, p, t, body).then(r => r.status)))
    assert.deepEqual(got, want, `${m} ${p}`)
    assert.equal((await call(m, p, undefined, body)).status, 401); assert.equal((await call(m, p, (await session()).owner_token, body)).status, 403)
  }
  assert.equal((await call('DELETE', b, e.editor_token)).status, 403)
  assert.equal((await call('POST', `${b}/objects`, e.editor_token, { type: 'blob' })).status, 400); assert.equal((await call('POST', `${b}/objects`, e.editor_token, { type: 'rect', x: 'a' })).status, 400)
  assert.equal((await call('PATCH', `${b}/objects/nope`, e.editor_token, { x: 1 })).status, 404); assert.equal((await call('GET', '/boards/nope/objects', e.editor_token)).status, 404)
  assert.equal((await fetch('http://127.0.0.1:4200/internal/boards/x/list', { method: 'POST' })).status, 401)
})

test('a viewer or commenter cannot write through the socket, and a role change applies at once', async () => {
  const e = await session()
  for (const t of [e.viewer_token, e.commenter_token]) { const c = await join(WS[0], e.board_id, t); createObj(c.doc, { id: 'evil', type: 'sticky' }); await until(() => c.denied, 'denied'); c.close() }
  assert.equal((await list(e)).length, 0)
  assert.equal((await join(WS[0], e.board_id, 'bad-token')).code, 4003); assert.equal((await join(WS[0], e.board_id, (await session()).owner_token)).code, 4003)
  const c = await join(WS[1], e.board_id, e.editor_token), me = (await call('GET', '/me', e.editor_token)).body.user.id
  await call('PUT', `/boards/${e.board_id}/members`, e.owner_token, { user_id: me, role: 'viewer' })
  await until(() => c.code === 4001, 'kick'); assert.equal((await join(WS[1], e.board_id, e.editor_token)).role, 'viewer')
})

test('REST and sockets on two instances converge with no lost edits under load', async () => {
  const e = await session(), clients = await Promise.all(Array.from({ length: 10 }, (_, i) => join(WS[i % 2]!, e.board_id, i % 3 ? e.editor_token : e.owner_token)))
  const rest = Promise.all(Array.from({ length: 200 }, (_, i) => call('POST', `/boards/${e.board_id}/objects`, i % 2 ? e.owner_token : e.editor_token, { type: 'sticky', x: i, y: 0, w: 10, h: 10, text: `r${i}` })))
  for (let i = 0; i < 50; i++) { clients.forEach((c, k) => createObj(c.doc, { id: `c${k}-${i}`, type: 'rect', x: i, y: k })); await new Promise(r => setTimeout(r, 4)) }
  const ids = (await rest).map(r => { assert.equal(r.status, 200); return r.body.id })
  await until(() => clients.every(c => objectsOf(c.doc).size === 700), '700 objects everywhere')
  const sort = (o: any[]) => o.sort((a, b) => (a.id < b.id ? -1 : 1)), server = sort(await list(e))
  assert.equal(server.length, 700); for (const c of clients) assert.deepEqual(sort(readAll(c.doc)), server)
  // Everyone moves the same objects at once, half over REST: all replicas agree on one winner.
  await Promise.all([...ids.slice(0, 20).map((id, i) => call('PATCH', `/boards/${e.board_id}/objects/${id}`, e.editor_token, { x: 1000 + i })), ...clients.map(async (c, k) => ids.slice(0, 20).forEach(id => patchObj(c.doc, id, { x: k })))])
  await until(async () => { const v = JSON.stringify(sort(await list(e))); return clients.every(c => JSON.stringify(sort(readAll(c.doc))) === v) }, 'agreement')
  clients.forEach(c => c.close())
})

test('updates are compacted into a snapshot without loss', async () => {
  const e = await session(), c = await join(WS[0], e.board_id, e.owner_token)
  for (let i = 0; i < 230; i++) { createObj(c.doc, { id: `o${i}`, type: 'sticky', text: `t${i}` }); const n = c.acked; await until(() => c.acked > n, 'ack') }
  const rows = async () => Number((await db.query('SELECT count(*) FROM updates WHERE board_id=$1', [e.board_id])).rows[0].count)
  await until(async () => await rows() < 60, 'compaction')
  assert.equal((await db.query('SELECT 1 FROM snapshots WHERE board_id=$1', [e.board_id])).rowCount, 1)
  c.close(); assert.equal(objectsOf((await join(WS[1], e.board_id, e.viewer_token)).doc).size, 230)
})

test('offline edits from two people merge on reconnect', async () => {
  const e = await session(), id = (await call('POST', `/boards/${e.board_id}/objects`, e.owner_token, { type: 'sticky', x: 0, y: 0, w: 9, h: 9, text: 'plan' })).body.id
  const a = await join(WS[0], e.board_id, e.owner_token), b = await join(WS[1], e.board_id, e.editor_token)
  a.close(); b.close(); await until(() => a.code && b.code, 'close')
  patchObj(a.doc, id, { text: 'our plan', x: 40 }); patchObj(b.doc, id, { text: 'plan B', color: 'blue' }); createObj(a.doc, { id: 'fromA', type: 'rect' }); createObj(b.doc, { id: 'fromB', type: 'rect' })
  const a2 = await join(WS[0], e.board_id, e.owner_token, a.doc), b2 = await join(WS[1], e.board_id, e.editor_token, b.doc)
  await until(() => objectsOf(a.doc).size === 3 && objectsOf(b.doc).size === 3, 'merge')
  await until(async () => { const o = (await list(e)).find(o => o.id === id); return o.text === 'our plan B' && o.x === 40 && o.color === 'blue' }, 'merged fields')
  a2.close(); b2.close()
})

test('versions restore as a live edit, and the previous state is kept', async () => {
  const e = await session(), b = `/boards/${e.board_id}`, id = (await call('POST', `${b}/objects`, e.editor_token, { type: 'text', x: 0, y: 0, w: 9, h: 9, text: 'before' })).body.id
  await call('POST', `${b}/versions`, e.editor_token, { name: 'v1' })
  const c = await join(WS[1], e.board_id, e.viewer_token)
  await call('PATCH', `${b}/objects/${id}`, e.editor_token, { text: 'after' }); await call('POST', `${b}/objects`, e.editor_token, { type: 'rect' })
  const v = (await call('GET', `${b}/versions`, e.viewer_token)).body.versions.find((v: any) => v.name === 'v1')
  assert.equal((await call('POST', `${b}/versions/${v.id}/restore`, (await session()).owner_token)).status, 403)
  assert.equal((await call('POST', `${b}/versions/${v.id}/restore`, e.editor_token)).status, 200)
  await until(() => { const o = readAll(c.doc); return o.length === 1 && o[0]!.text === 'before' }, 'restore reaching an open client')
  assert.ok((await call('GET', `${b}/versions`, e.viewer_token)).body.versions.some((v: any) => v.name?.startsWith('Before restoring') && v.objects === 2)); c.close()
})

test('comments: threads, mentions, notifications', async () => {
  const e = await session(), b = `/boards/${e.board_id}`
  const r = await call('POST', `${b}/comments`, e.commenter_token, { body: 'Can you look, @Eval owner? mail@eval editors' }); assert.equal(r.body.notified, 1)
  const n = async (t: string) => (await call('GET', '/notifications', t)).body.notifications
  assert.equal((await n(e.owner_token))[0].kind, 'mention'); assert.equal((await n(e.editor_token)).length, 0)
  await call('POST', `${b}/comments`, e.owner_token, { body: 'Done', parent_id: r.body.id }); assert.equal((await n(e.commenter_token))[0].kind, 'reply')
  assert.equal((await call('DELETE', `${b}/comments/${r.body.id}`, e.editor_token)).status, 403)
  await call('POST', '/notifications/read', e.owner_token); assert.ok((await n(e.owner_token)).every((v: any) => v.read))
})

test('accounts, workspaces and share links', async () => {
  const mail = `a${Date.now()}@example.com`, a = (await call('POST', '/auth/signup', undefined, { name: 'Asha', email: mail, password: 'correct horse' })).body
  assert.equal((await call('POST', '/auth/signup', undefined, { name: 'X', email: mail, password: 'correct horse' })).status, 409)
  assert.equal((await call('POST', '/auth/login', undefined, { email: mail, password: 'wrong' })).status, 401); assert.equal((await call('POST', '/auth/login', undefined, { email: mail, password: 'correct horse' })).status, 200)
  const ws = (await call('GET', '/home', a.token)).body.workspaces[0].id, id = (await call('POST', '/boards', a.token, { workspace_id: ws, title: 'R', template: 'retro' })).body.id
  assert.equal((await call('GET', `/boards/${id}/objects`, a.token)).body.objects.length, 7)
  const link = (await call('POST', `/boards/${id}/links`, a.token, { role: 'commenter' })).body.token
  const g = (await call('POST', `/share/${link}/join`, undefined, { name: 'Guest' })).body; assert.equal((await call('GET', `/boards/${id}`, g.token)).body.role, 'commenter')
  await call('POST', `/share/${link}/join`, a.token); assert.equal((await call('GET', `/boards/${id}`, a.token)).body.role, 'owner')
  await call('DELETE', `/boards/${id}/links/${link}`, a.token); assert.equal((await call('POST', `/share/${link}/join`, undefined, { name: 'Late' })).status, 404)
  await call('POST', '/auth/logout', a.token); assert.equal((await call('GET', '/me', a.token)).status, 401)
})

test('AI jobs run async and land as one edit', async () => {
  const e = await session(), b = `/boards/${e.board_id}`, c = await join(WS[0], e.board_id, e.viewer_token)
  for (const t of ['speed is bad', 'speed again', 'design nice', 'design ok']) await call('POST', `${b}/objects`, e.editor_token, { type: 'sticky', x: 0, y: 0, w: 180, h: 180, text: t })
  for (const body of [{ kind: 'cluster' }, { kind: 'diagram', prompt: 'a URL shortener' }, { kind: 'summary' }, { kind: 'critique' }]) {
    const j = (await call('POST', `${b}/ai`, e.editor_token, body)).body.job; assert.equal(j.status, 'queued')
    await until(async () => (await call('GET', `${b}/ai`, e.viewer_token)).body.jobs.find((x: any) => x.id === j.id).status === 'done', body.kind)
  }
  await until(() => objectsOf(c.doc).size === 4 + 2 + 12 + 4, 'AI objects on the socket')
  assert.ok((await call('GET', `${b}/comments`, e.viewer_token)).body.comments.some((v: any) => v.author_name === 'Mirro AI'))
  const j = (await call('POST', `/boards/${(await session()).board_id}/ai`, e.editor_token, { kind: 'summary' })); assert.equal(j.status, 403); c.close()
})

test('killing a sync server loses nothing that was acknowledged', async () => {
  const e = await session(), ids: string[] = []
  const post = async (i: number) => { const r = await call('POST', `/boards/${e.board_id}/objects`, e.editor_token, { type: 'sticky', x: i, y: 0, w: 9, h: 9 }); if (r.status === 200) ids.push(r.body.id); return r.status }
  const load = Promise.all(Array.from({ length: 120 }, async (_, i) => { await new Promise(r => setTimeout(r, i * 5)); return post(i) }))
  setTimeout(() => void s.kill('sync1'), 200)
  const codes = await load; await new Promise(r => setTimeout(r, 1500)); await s.kill('sync2')
  await until(async () => (await call('GET', `/boards/${e.board_id}/objects`, e.viewer_token)).status === 200, 'recovery', 15_000)
  const have = new Set((await list(e)).map(o => o.id)); assert.ok(ids.every(i => have.has(i)), 'acknowledged objects survived'); assert.ok(codes.filter(c => c === 200).length > 100)
})
