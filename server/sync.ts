// Realtime sync server. The only process that writes board content.
// Browsers connect over WebSocket; the API and the AI worker use the internal HTTP ops below.
// Run as many instances as you like: they exchange updates over Redis pub/sub.
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { WebSocketServer, type WebSocket } from 'ws'
import * as Y from 'yjs'
import * as sync from 'y-protocols/sync'
import * as aw from 'y-protocols/awareness'
import * as enc from 'lib0/encoding'
import * as dec from 'lib0/decoding'
import { MSG } from '../shared/protocol.ts'
import { applyAi, createObj, deleteObjs, patchObj, readAll, replaceAll } from '../shared/board.ts'
import { atLeast, boardRole, CH, channel, db, migrate, onShutdown, pack, q, redis, sameSecret, tx, userFor, type BoardEvent, type Role } from './lib.ts'

const PORT = Number(process.env.SYNC_PORT ?? 4100)
const FLUSH_MS = 20            // group-commit window: one INSERT per board per window
const COMPACT_AT = 200         // incremental rows before they are folded into the snapshot
const VERSION_EVERY = '10 minutes'
const IDLE_MS = 30_000
const ME = randomBytes(16)
const pub = redis(), sub = redis()

type Conn = { ws: WebSocket; user: string; role: Role; clients: Set<number>; unacked: number; alive: boolean }

const loadState = async (boardId: string) =>
  // One statement, so snapshot and updates come from the same moment even while compaction runs.
  (await q<{ data: Buffer }>('SELECT data FROM snapshots WHERE board_id=$1 UNION ALL SELECT data FROM updates WHERE board_id=$1', [boardId])).map(r => r.data)

class Room {
  id: string
  doc = new Y.Doc()
  awareness = new aw.Awareness(this.doc)
  conns = new Set<Conn>()
  touched = Date.now()
  rows = 0
  dirty = false // changed since the last version check
  pending: Uint8Array[] = []
  private flushing: Promise<void> | null = null
  private healing = false

  constructor(id: string) {
    this.id = id
    this.awareness.setLocalState(null)
    this.doc.on('update', (u: Uint8Array, origin: unknown) => {
      this.broadcast(encode(MSG.sync, e => sync.writeUpdate(e, u)), origin)
      if (origin === 'remote') return // already persisted by the instance that received it
      this.pending.push(u)
      void this.flush()
    })
    this.awareness.on('update', ({ added, updated, removed }: Record<'added' | 'updated' | 'removed', number[]>, origin: unknown) => {
      const ids = [...added, ...updated, ...removed]
      const u = aw.encodeAwarenessUpdate(this.awareness, ids)
      this.broadcast(encode(MSG.awareness, e => enc.writeVarUint8Array(e, u)), origin)
      if (origin !== 'remote' && origin !== 'timeout') void pub.publish(channel(id), pack(CH.awareness, ME, u))
      const c = origin as Conn
      if (c?.clients) { for (const i of [...added, ...updated]) c.clients.add(i); for (const i of removed) c.clients.delete(i) }
    })
  }

  async load() {
    // Subscribe before reading: writers persist first and publish second, so nothing falls in between.
    await sub.subscribe(channel(this.id))
    await this.pull()
    void pub.publish(channel(this.id), pack(CH.whoIsHere, ME, new Uint8Array()))
  }
  async pull() {
    const parts = await loadState(this.id)
    this.rows = Math.max(0, parts.length - 1)
    this.doc.transact(() => { for (const p of parts) Y.applyUpdate(this.doc, p, 'remote') }, 'remote')
  }

  broadcast(msg: Uint8Array, except?: unknown) {
    for (const c of this.conns) if (c !== except && c.ws.readyState === 1) c.ws.send(msg)
  }

  /** Persist everything received so far, then tell the other instances. Resolves once durable. */
  flush(): Promise<void> {
    return this.flushing ??= (async () => {
      while (true) {
        await new Promise(r => setTimeout(r, FLUSH_MS))
        // Copy: more edits are pushed to `pending` while the INSERT below is in flight.
        const batch = this.pending.slice(), acks = [...this.conns].map(c => [c, c.unacked] as const).filter(a => a[1])
        if (batch.length) {
          const data = batch.length === 1 ? batch[0]! : Y.mergeUpdates(batch)
          try {
            await q('INSERT INTO updates (board_id,data) VALUES ($1,$2)', [this.id, Buffer.from(data)])
          } catch (e) {
            if ((e as { code?: string }).code === '23503') { this.pending = []; break } // board was deleted
            console.error('persist failed, retrying', this.id, (e as Error).message)
            await new Promise(r => setTimeout(r, 500))
            continue // batch is still in `pending`
          }
          this.pending = this.pending.slice(batch.length)
          this.rows++; this.dirty = true
          void pub.publish(channel(this.id), pack(CH.update, ME, data))
        }
        for (const [c, n] of acks) { c.unacked -= n; if (c.ws.readyState === 1) c.ws.send(encode(MSG.ack, e => enc.writeVarUint(e, n))) }
        if (!this.pending.length && ![...this.conns].some(c => c.unacked)) break
      }
    })().finally(() => {
      this.flushing = null
      if (this.pending.length) void this.flush()
      else if (this.rows >= COMPACT_AT) { this.rows = 0; void compact(this.id).catch(e => console.error('compact', e.message)) }
    })
  }
  async settled() { do await this.flush(); while (this.pending.length) }

  onRedis(kind: number, data: Uint8Array) {
    if (kind === CH.update) {
      Y.applyUpdate(this.doc, data, 'remote')
      this.dirty = true
      // A gap means pub/sub dropped a message. The database has it.
      if (this.doc.store.pendingStructs && !this.healing) { this.healing = true; void this.pull().catch(() => {}).finally(() => { this.healing = false }) }
    } else if (kind === CH.awareness) aw.applyAwarenessUpdate(this.awareness, data, 'remote')
    else if (kind === CH.whoIsHere) {
      const ids = [...this.conns].flatMap(c => [...c.clients])
      if (ids.length) void pub.publish(channel(this.id), pack(CH.awareness, ME, aw.encodeAwarenessUpdate(this.awareness, ids)))
    } else if (kind === CH.event) {
      const e = JSON.parse(Buffer.from(data).toString()) as BoardEvent
      if (e.t === 'kick') { for (const c of this.conns) if (c.user === e.user) c.ws.close(4001, 'role changed') }
      else if (e.t === 'deleted') { for (const c of this.conns) c.ws.close(4004, 'deleted') }
      else this.broadcast(encode(MSG.event, x => enc.writeVarString(x, JSON.stringify(e))))
    }
  }
}

function encode(type: number, body: (e: enc.Encoder) => void) {
  const e = enc.createEncoder()
  enc.writeVarUint(e, type); body(e)
  return enc.toUint8Array(e)
}

/** Fold incremental updates into one snapshot. Deletes exactly the rows it merged, so it is safe beside live writers. */
export async function compact(boardId: string) {
  await tx(async c => {
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [boardId])
    const rows = (await c.query('SELECT id,data FROM updates WHERE board_id=$1 ORDER BY id', [boardId])).rows
    if (!rows.length) return
    const snap = (await c.query('SELECT data FROM snapshots WHERE board_id=$1', [boardId])).rows[0]
    const doc = new Y.Doc()
    doc.transact(() => { if (snap) Y.applyUpdate(doc, snap.data); for (const r of rows) Y.applyUpdate(doc, r.data) })
    // encodeStateAsUpdate keeps out-of-order leftovers too, so nothing is lost if a dependency is still in flight.
    await c.query('INSERT INTO snapshots VALUES ($1,$2,now()) ON CONFLICT (board_id) DO UPDATE SET data=excluded.data, at=now()', [boardId, Buffer.from(Y.encodeStateAsUpdate(doc))])
    await c.query('DELETE FROM updates WHERE board_id=$1 AND id = ANY($2)', [boardId, rows.map(r => r.id)])
    doc.destroy()
  })
}

async function saveVersion(room: Room, name: string | null, by: string | null) {
  await q('INSERT INTO versions (board_id,name,by_name,objects,data) VALUES ($1,$2,$3,$4,$5)',
    [room.id, name, by, readAll(room.doc).length, Buffer.from(Y.encodeStateAsUpdate(room.doc))])
  // ponytail: keeps the last 100 automatic versions per board; named ones are kept forever.
  await q(`DELETE FROM versions WHERE board_id=$1 AND name IS NULL AND id NOT IN (SELECT id FROM versions WHERE board_id=$1 AND name IS NULL ORDER BY id DESC LIMIT 100)`, [room.id])
}

// ---- Rooms ----
const rooms = new Map<string, Promise<Room>>()
const live = new Map<string, Room>()
function getRoom(id: string): Promise<Room> {
  let p = rooms.get(id)
  if (!p) {
    p = (async () => {
      const r = new Room(id)
      live.set(id, r) // before load(), so messages that arrive during it are applied
      try { await r.load(); return r }
      catch (e) { rooms.delete(id); live.delete(id); throw e }
    })()
    rooms.set(id, p)
  }
  return p.then(r => { r.touched = Date.now(); return r })
}
sub.on('messageBuffer', (ch: Buffer, m: Buffer) => {
  const room = live.get(ch.toString().slice(6))
  if (!room || ME.equals(m.subarray(1, 17))) return
  try { room.onRedis(m[0]!, m.subarray(17)) } catch (e) { console.error('redis message', e) }
})
// Pub/sub has no replay. After a reconnect, re-read every open board from Postgres.
let first = true
sub.on('ready', () => { if (first) { first = false; return } for (const r of live.values()) void r.pull().catch(e => console.error('repull', e.message)) })

async function housekeeping() {
  for (const r of [...live.values()]) {
    try {
      if (r.dirty) {
        r.dirty = false
        const recent = await q(`SELECT 1 FROM versions WHERE board_id=$1 AND created_at > now()-interval '${VERSION_EVERY}' LIMIT 1`, [r.id])
        if (!recent.length) await saveVersion(r, null, null)
        await q('UPDATE boards SET updated_at=now() WHERE id=$1', [r.id])
      }
      if (!r.conns.size && Date.now() - r.touched > IDLE_MS) {
        await r.settled()
        await compact(r.id)
        if (r.conns.size || r.pending.length || Date.now() - r.touched <= IDLE_MS) continue
        rooms.delete(r.id); live.delete(r.id)
        void sub.unsubscribe(channel(r.id))
        r.awareness.destroy(); r.doc.destroy()
      }
    } catch (e) { console.error('housekeeping', r.id, (e as Error).message) }
  }
}

// ---- WebSocket ----
const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 })
wss.on('connection', (ws: WebSocket, _req: unknown, boardId: string) => {
  let conn: Conn | null = null, room: Room | null = null, started = false
  const timer = setTimeout(() => { if (!conn) ws.close(4000, 'auth timeout') }, 10_000)
  ws.on('error', () => {})
  ws.on('close', () => {
    clearTimeout(timer)
    if (!conn || !room) return
    room.conns.delete(conn); room.touched = Date.now()
    const mine = [...conn.clients].filter(id => ![...room!.conns].some(c => c.clients.has(id)))
    aw.removeAwarenessStates(room.awareness, mine, null)
  })
  ws.on('pong', () => { if (conn) conn.alive = true })
  ws.on('message', async (raw: Buffer, binary: boolean) => {
    try {
      if (!conn) {
        if (started || binary) return
        started = true
        const user = await userFor(JSON.parse(raw.toString()).token)
        if (!user) return ws.close(4003, 'unauthorized')
        // Join the room first and read the role second: a role change after this point reaches us as a kick.
        const role0 = await boardRole(boardId, user.id)
        if (!role0) return ws.close(4003, 'forbidden')
        room = await getRoom(boardId)
        if (ws.readyState !== 1) return
        const c: Conn = { ws, user: user.id, role: 'viewer', clients: new Set(), unacked: 0, alive: true }
        room.conns.add(c)
        conn = c
        const role = await boardRole(boardId, user.id)
        if (!role) return ws.close(4003, 'forbidden')
        c.role = role
        ws.send(JSON.stringify({ role }))
        ws.send(encode(MSG.sync, e => sync.writeSyncStep1(e, room!.doc)))
        const ids = [...room.awareness.getStates().keys()]
        if (ids.length) ws.send(encode(MSG.awareness, e => enc.writeVarUint8Array(e, aw.encodeAwarenessUpdate(room!.awareness, ids))))
        return
      }
      const d = dec.createDecoder(new Uint8Array(raw))
      const type = dec.readVarUint(d)
      if (type === MSG.awareness) aw.applyAwarenessUpdate(room!.awareness, dec.readVarUint8Array(d), conn)
      else if (type === MSG.sync) {
        const kind = dec.readVarUint(d)
        if (kind === sync.messageYjsSyncStep1) ws.send(encode(MSG.sync, e => sync.readSyncStep1(d, e, room!.doc)))
        else if (!atLeast(conn.role, 'editor')) ws.send(encode(MSG.denied, () => {}))
        else {
          Y.applyUpdate(room!.doc, dec.readVarUint8Array(d), conn)
          conn.unacked++ // acknowledged by flush(), after the INSERT
          void room!.flush()
        }
      }
    } catch (e) { console.error('ws message', (e as Error).message); ws.close(1003, 'bad message') }
  })
})
setInterval(() => {
  for (const r of live.values()) for (const c of r.conns) { if (!c.alive) c.ws.terminate(); else { c.alive = false; c.ws.ping() } }
}, 20_000)
setInterval(() => void housekeeping(), 10_000)

// ---- Internal ops, used by the API and the AI worker ----
const OPS: Record<string, (r: Room, b: any) => unknown> = {
  list: r => ({ objects: readAll(r.doc) }),
  create: (r, b) => { r.doc.transact(() => { for (const o of b.objects) createObj(r.doc, o) }, 'api'); return { ok: true } },
  patch: (r, b) => ({ ok: r.doc.transact(() => patchObj(r.doc, b.id, b.fields), 'api') }),
  delete: (r, b) => { r.doc.transact(() => deleteObjs(r.doc, b.ids), 'api'); return { ok: true } },
  ai: (r, b) => ({ applied: r.doc.transact(() => applyAi(r.doc, b.jobId, b.meta, b.plan), 'ai') }),
  version: async (r, b) => { await saveVersion(r, b.name, b.by); return { ok: true } },
  restore: async (r, b) => {
    const v = (await q('SELECT data,created_at FROM versions WHERE id=$1 AND board_id=$2', [b.version, r.id]))[0]
    if (!v) return { ok: false }
    const old = new Y.Doc()
    Y.applyUpdate(old, v.data)
    const target = readAll(old)
    old.destroy()
    await saveVersion(r, `Before restoring ${new Date(v.created_at).toISOString().slice(0, 16).replace('T', ' ')} UTC`, b.by)
    r.doc.transact(() => replaceAll(r.doc, target), 'restore')
    return { ok: true, objects: target.length }
  },
}

const http = createServer(async (req, res) => {
  const send = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
  try {
    if (req.url === '/health') return send(200, { ok: true, boards: live.size })
    const m = /^\/internal\/boards\/([^/]+)\/(\w+)$/.exec(req.url ?? '')
    if (!m || !Object.hasOwn(OPS, m[2]!)) return send(404, {})
    if (!sameSecret(req.headers['x-internal-secret'] as string)) return send(401, {})
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const room = await getRoom(decodeURIComponent(m[1]!))
    const out = await OPS[m[2]!]!(room, JSON.parse(Buffer.concat(chunks).toString() || '{}'))
    if (room.pending.length) await room.settled() // answer only once the write is durable
    send(200, out)
  } catch (e) { console.error('op', req.url, e); send(500, {}) }
})
http.on('upgrade', (req, socket, head) => {
  const m = /^\/sync\/([\w-]+)$/.exec((req.url ?? '').split('?')[0]!)
  if (!m) return socket.destroy()
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req, m[1]))
})

await migrate()
http.listen(PORT, () => console.log(`sync on ${PORT}`))
onShutdown(async () => {
  for (const r of live.values()) { await r.settled(); for (const c of r.conns) c.ws.close(1012, 'restarting') }
  pub.disconnect(); sub.disconnect(); await db.end()
})
