// The browser's copy of one board: CRDT doc, offline cache, socket, presence and undo.
import { useSyncExternalStore } from 'react'
import * as Y from 'yjs'
import { IndexeddbPersistence } from 'y-indexeddb'
import * as sync from 'y-protocols/sync'
import * as aw from 'y-protocols/awareness'
import * as enc from 'lib0/encoding'
import * as dec from 'lib0/decoding'
import { MSG } from '../../shared/protocol.ts'
import { aiOf, aiStateOf, createObj, deleteObjs, objectsOf, patchObj, readObj, redoAi, undoAi, type Fields, type Obj } from '../../shared/board.ts'
import { token, type Me } from './api.ts'

export type Role = 'owner' | 'editor' | 'commenter' | 'viewer'
export type Status = 'connecting' | 'saving' | 'saved' | 'offline' | 'denied'
export type Peer = { client: number; user: { id: string; name: string; color: string }; cursor: { x: number; y: number } | null; sel: string[] }
const LOCAL = { local: true }
const PEER_COLORS = ['#d6336c', '#1971c2', '#2b8a3e', '#7048e8', '#c2410c', '#0b7285', '#a61e4d', '#5c940d']
export const colorFor = (id: string) => PEER_COLORS[[...id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % PEER_COLORS.length]!

/** A tiny observable value. */
export class Cell<T> {
  v: T
  private subs = new Set<() => void>()
  constructor(v: T) { this.v = v }
  set(v: T) { if (v !== this.v) { this.v = v; this.subs.forEach(f => f()) } }
  on = (f: () => void) => { this.subs.add(f); return () => { this.subs.delete(f) } }
  get = () => this.v
}
export const useCell = <T,>(c: Cell<T>) => useSyncExternalStore(c.on, c.get)

type Event = { t: string; [k: string]: any }
type Lists = { frames: string[]; connectors: string[]; items: string[] }

export class BoardStore {
  doc = new Y.Doc()
  awareness = new aw.Awareness(this.doc)
  objs = new Map<string, Obj>()
  lists = new Cell<Lists>({ frames: [], connectors: [], items: [] })
  status = new Cell<Status>('connecting')
  role: Cell<Role>
  loaded = new Cell(false)
  peers = new Cell<Peer[]>([])
  selection = new Cell<ReadonlySet<string>>(new Set())
  editing = new Cell<string | null>(null)
  undoState = new Cell('00')
  aiTick = new Cell(0)
  onEvent: (e: Event) => void = () => {}
  onAiEdit: (id: string) => void = () => {}
  id: string
  me: Me
  private idb: IndexeddbPersistence
  private subs = new Map<string, Set<() => void>>()
  private links = new Map<string, Set<string>>() // object id -> connectors attached to it
  private dirty = new Set<string>()
  private relist = false
  private timer = 0

  constructor(id: string, me: Me, role: Role) {
    this.id = id; this.me = me; this.role = new Cell(role)
    const started = Date.now()
    const objects = objectsOf(this.doc)
    objects.observeDeep(events => {
      for (const e of events) {
        if (e.path.length) this.touch(e.path[0] as string)
        else for (const k of e.changes.keys.keys()) this.touch(k)
      }
    })
    aiOf(this.doc).observe(e => {
      for (const k of e.keysChanged) {
        const a = aiOf(this.doc).get(k)
        if (!a || a.at < started - 5000) continue
        if (a.by === me.id) this.pushUndo(`ai:${k}`)
        this.onAiEdit(k)
      }
      this.aiTick.set(this.aiTick.v + 1)
    })
    aiStateOf(this.doc).observe(() => { this.aiTick.set(this.aiTick.v + 1); this.syncUndo() })
    this.um = new Y.UndoManager(objects, { trackedOrigins: new Set([LOCAL]), captureTimeout: 1e9 })
    this.um.on('stack-item-added', (e: { type: string }) => { if (!this.replaying && e.type === 'undo') this.pushUndo('y') })
    this.awareness.setLocalState({ user: { id: me.id, name: me.name, color: colorFor(me.id) }, cursor: null, sel: [] })
    this.awareness.on('change', () => {
      const out: Peer[] = []
      this.awareness.getStates().forEach((s, client) => { if (client !== this.doc.clientID && s.user?.name) out.push({ client, user: s.user, cursor: s.cursor ?? null, sel: Array.isArray(s.sel) ? s.sel : [] }) })
      this.peers.set(out)
    })
    this.selection.on(() => this.awareness.setLocalStateField('sel', [...this.selection.v].slice(0, 200)))
    // Keyed by user as well, so someone else signing in on this browser never sees a cached board.
    this.idb = new IndexeddbPersistence(`mirro:${me.id}:${id}`, this.doc)
    void this.idb.whenSynced.then(() => { if (this.objs.size || this.dirty.size) this.loaded.set(true); this.connect() })
    this.doc.on('update', this.onUpdate)
    addEventListener('online', this.online); addEventListener('offline', this.offline); addEventListener('beforeunload', this.leave)
  }

  // ---- Objects -> React. Changes are gathered and delivered at most once per frame. ----
  private touch(id: string) {
    this.dirty.add(id)
    if (!this.timer) this.timer = window.setTimeout(this.deliver, 12)
  }
  private deliver = () => {
    this.timer = 0
    const notify = new Set<string>()
    for (const id of this.dirty) {
      const prev = this.objs.get(id), m = objectsOf(this.doc).get(id), next = m ? readObj(id, m) : null
      if (next) this.objs.set(id, next); else this.objs.delete(id)
      if (!prev !== !next || prev?.z !== next?.z || prev?.type !== next?.type) this.relist = true
      for (const end of ['from', 'to'] as const) if (prev?.[end] !== next?.[end]) {
        if (prev?.[end]) this.links.get(prev[end])?.delete(id)
        if (next?.[end]) { let s = this.links.get(next[end]); if (!s) this.links.set(next[end], s = new Set()); s.add(id) }
      }
      notify.add(id); this.links.get(id)?.forEach(c => notify.add(c))
    }
    this.dirty.clear()
    // Connectors re-render when an endpoint moves, so they need a fresh identity.
    for (const id of notify) { const o = this.objs.get(id); if (o?.type === 'connector') this.objs.set(id, { ...o }) }
    if (this.relist) {
      this.relist = false
      const l: Lists = { frames: [], connectors: [], items: [] }
      for (const o of [...this.objs.values()].sort((a, b) => a.z - b.z || (a.id < b.id ? -1 : 1))) (o.type === 'frame' ? l.frames : o.type === 'connector' ? l.connectors : l.items).push(o.id)
      this.lists.set(l)
      if ([...this.selection.v].some(i => !this.objs.has(i))) this.selection.set(new Set([...this.selection.v].filter(i => this.objs.has(i))))
      if (this.editing.v && !this.objs.has(this.editing.v)) this.editing.set(null)
    }
    for (const id of notify) this.subs.get(id)?.forEach(f => f())
    this.moved.set(this.moved.v + 1)
  }
  moved = new Cell(0)
  subscribe(id: string, f: () => void) {
    let s = this.subs.get(id)
    if (!s) this.subs.set(id, s = new Set())
    s.add(f)
    return () => { s.delete(f); if (!s.size) this.subs.delete(id) }
  }
  get canEdit() { return this.role.v === 'owner' || this.role.v === 'editor' }

  // ---- Edits ----
  /** Call at the start of a user action: everything until the next step() undoes together. */
  step() { this.um.stopCapturing() }
  edit(f: (d: Y.Doc) => void) { if (this.canEdit) { this.doc.transact(() => f(this.doc), LOCAL); if (this.timer) { clearTimeout(this.timer); this.deliver() } } }
  create(o: Parameters<typeof createObj>[1][]) { this.edit(d => o.forEach(v => createObj(d, v))) }
  patch(list: [string, Fields][]) { this.edit(d => list.forEach(([id, f]) => patchObj(d, id, f))) }
  remove(ids: Iterable<string>) { this.step(); this.edit(d => deleteObjs(d, ids)); this.step() }
  text(id: string) { const t = objectsOf(this.doc).get(id)?.get('text'); return t instanceof Y.Text ? t : null }

  // ---- Undo. My own edits come from Y.UndoManager; AI edits I asked for carry their own inverse. ----
  private um: Y.UndoManager
  private undos: string[] = []
  private redos: string[] = []
  private replaying = false
  private pushUndo(k: string) { if (k !== 'y') this.um.stopCapturing(); this.undos.push(k); this.redos = []; this.syncUndo() }
  private syncUndo() {
    // UndoManager drops steps that no longer change anything; keep our order list the same length.
    const fix = (list: string[], n: number) => { let extra = list.filter(k => k === 'y').length - n; return list.filter(k => k !== 'y' || extra-- <= 0) }
    this.undos = fix(this.undos, this.um.undoStack.length)
    this.redos = fix(this.redos, this.um.redoStack.length)
    this.undoState.set(`${+!!this.undos.length}${+!!this.redos.length}`)
  }
  private replay(from: 'undos' | 'redos') {
    if (!this.canEdit) return
    const to = from === 'undos' ? 'redos' : 'undos', undo = from === 'undos'
    this.um.stopCapturing()
    this.replaying = true
    try {
      for (let k; (k = this[from].pop());) {
        const ok = k === 'y' ? !!(undo ? this.um.undo() : this.um.redo()) : this.toggleAi(k.slice(3), undo)
        if (ok) { this[to].push(k); break }
      }
    } finally { this.replaying = false }
    this.syncUndo()
  }
  undo() { this.replay('undos') }
  redo() { this.replay('redos') }
  /** Any editor may undo or redo any AI edit. It is an ordinary change to the doc, so it reaches everyone. */
  toggleAi(id: string, undo: boolean) { return this.canEdit && this.doc.transact(() => (undo ? undoAi : redoAi)(this.doc, id), 'ai-toggle') }

  // ---- Socket ----
  private ws: WebSocket | null = null
  private ready = false
  private queue: Uint8Array[] = []
  private sendTimer = 0
  private unacked = 0
  private retry = 0
  private retryTimer = 0
  private closed = false

  private onUpdate = (u: Uint8Array, origin: unknown) => {
    if (origin === 'server' || origin === this.idb) return
    if (!this.ready) { this.status.set(this.status.v === 'connecting' ? 'connecting' : 'offline'); return } // sent by the handshake on reconnect
    this.queue.push(u)
    this.status.set('saving')
    this.sendTimer ||= window.setTimeout(this.flush, 25)
  }
  private flush = () => {
    this.sendTimer = 0
    if (!this.queue.length || !this.ready) return
    const u = this.queue.length === 1 ? this.queue[0]! : Y.mergeUpdates(this.queue)
    this.queue = []; this.unacked++
    this.send(MSG.sync, e => sync.writeUpdate(e, u))
  }
  private send(type: number, body: (e: enc.Encoder) => void) {
    if (this.ws?.readyState !== 1) return
    const e = enc.createEncoder()
    enc.writeVarUint(e, type); body(e)
    this.ws.send(enc.toUint8Array(e))
  }
  private online = () => { this.retry = 0; if (!this.ws) this.connect() }
  /** Act on a dead connection now. A browser can take a minute to report the close itself. */
  private drop = () => { const ws = this.ws; if (ws) { ws.onclose?.(new CloseEvent('close', { code: 4999 })); ws.close() } }
  private offline = () => this.drop()
  // An edit unacknowledged for 10 s means the connection is dead even if the browser has not noticed.
  private waiting = 0
  private watchdog = setInterval(() => { this.waiting = this.unacked ? this.waiting + 1 : 0; if (this.waiting > 5) { this.waiting = 0; this.drop() } }, 2000)
  private leave = () => { this.flush(); aw.removeAwarenessStates(this.awareness, [this.doc.clientID], 'leave') }
  private onAwareness = ({ added, updated, removed }: Record<string, number[]>, origin: unknown) => {
    // The server may announce that we left (an old connection of ours closing). Correct it.
    if ((origin === 'server' && !removed!.includes(this.doc.clientID)) || origin === 'timeout') return
    if (origin === 'server') { added = []; updated = []; removed = [this.doc.clientID] }
    this.send(MSG.awareness, e => enc.writeVarUint8Array(e, aw.encodeAwarenessUpdate(this.awareness, [...added!, ...updated!, ...removed!])))
  }

  private connect() {
    clearTimeout(this.retryTimer)
    if (this.closed || this.ws) return
    const ws = this.ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/sync/${this.id}`)
    ws.binaryType = 'arraybuffer'
    ws.onopen = () => ws.send(JSON.stringify({ token: token() }))
    ws.onmessage = e => this.receive(e.data)
    ws.onclose = e => {
      if (this.ws !== ws) return
      this.ws = null; this.ready = false; this.queue = []; this.unacked = 0
      this.awareness.off('update', this.onAwareness)
      aw.removeAwarenessStates(this.awareness, [...this.awareness.getStates().keys()].filter(c => c !== this.doc.clientID), 'server')
      if (this.closed) return
      if (e.code === 4003 || e.code === 4004) { this.closed = true; this.status.set('denied'); void this.idb.clearData(); return }
      this.status.set('offline')
      this.retryTimer = window.setTimeout(() => this.connect(), e.code === 4001 ? 50 : Math.min(8000, 300 * 2 ** this.retry++) * (0.7 + Math.random() * 0.6))
    }
  }

  private receive(data: string | ArrayBuffer) {
    if (typeof data === 'string') {
      this.role.set(JSON.parse(data).role)
      if (!this.canEdit) this.editing.set(null)
      this.send(MSG.sync, e => sync.writeSyncStep1(e, this.doc))
      this.awareness.on('update', this.onAwareness)
      // Bump the clock so peers accept our state again after a reconnect.
      this.awareness.setLocalState(this.awareness.getLocalState())
      return
    }
    const d = dec.createDecoder(new Uint8Array(data)), type = dec.readVarUint(d)
    if (type === MSG.sync) {
      const kind = dec.readVarUint(d), body = dec.readVarUint8Array(d)
      if (kind === sync.messageYjsSyncStep1) {
        const mine = Y.encodeStateAsUpdate(this.doc, body), ds = Y.decodeUpdate(mine)
        if (this.canEdit) {
          this.ready = true; this.retry = 0; this.unacked = 1
          this.status.set('saving')
          this.send(MSG.sync, e => { enc.writeVarUint(e, sync.messageYjsSyncStep2); enc.writeVarUint8Array(e, mine) })
        } else if (ds.structs.length) {
          // Edits made here before the role was lowered can never be accepted. Start again from the server's copy.
          this.closed = true
          void this.idb.clearData().then(() => location.reload())
        } else { this.ready = true; this.retry = 0; this.status.set('saved') }
      } else {
        Y.applyUpdate(this.doc, body, 'server')
        if (kind === sync.messageYjsSyncStep2) this.loaded.set(true)
      }
    } else if (type === MSG.awareness) aw.applyAwarenessUpdate(this.awareness, dec.readVarUint8Array(d), 'server')
    else if (type === MSG.ack) { this.unacked = Math.max(0, this.unacked - dec.readVarUint(d)); if (!this.unacked && !this.queue.length) this.status.set('saved') }
    else if (type === MSG.event) this.onEvent(JSON.parse(dec.readVarString(d)))
  }

  destroy() {
    this.leave(); this.closed = true
    clearTimeout(this.retryTimer); clearTimeout(this.timer); clearInterval(this.watchdog)
    removeEventListener('online', this.online); removeEventListener('offline', this.offline); removeEventListener('beforeunload', this.leave)
    this.ws?.close(); this.um.destroy(); void this.idb.destroy(); this.awareness.destroy(); this.doc.destroy()
  }
}
