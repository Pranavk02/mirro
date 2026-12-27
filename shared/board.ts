// The board's CRDT schema. Used unchanged by the browser, the sync server and the tests.
//
//   objects : Y.Map<id, Y.Map<field, value>>   each field is its own last-writer-wins register,
//                                              `text` is a Y.Text so concurrent typing merges
//   ai      : Y.Map<jobId, AiEdit>             what each AI edit created and moved
//   aiState : Y.Map<jobId, AiState>            whether that edit is currently undone
import * as Y from 'yjs'

export const TYPES = ['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame'] as const
export type ObjType = (typeof TYPES)[number]
export type Obj = {
  id: string; type: ObjType; x: number; y: number; w: number; h: number; text: string
  z: number; color?: string; from?: string; to?: string
}
export type Fields = Partial<Omit<Obj, 'id' | 'type'>>
export type AiEdit = {
  label: string; by: string; byName: string; at: number
  created: string[]
  moved: Record<string, { before: Fields; after: Fields }>
}
export type AiState = { undone: boolean; saved: Obj[] }

export const DEFAULT_SIZE: Record<ObjType, [number, number]> = {
  sticky: [180, 180], rect: [180, 110], ellipse: [180, 110], text: [240, 40], connector: [160, 0], frame: [560, 400],
}
const FIELDS = ['x', 'y', 'w', 'h', 'z', 'color', 'from', 'to'] as const

export const objectsOf = (doc: Y.Doc) => doc.getMap<Y.Map<unknown>>('objects')
export const aiOf = (doc: Y.Doc) => doc.getMap<AiEdit>('ai')
export const aiStateOf = (doc: Y.Doc) => doc.getMap<AiState>('aiState')

export function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('')
}

const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d)
const str = (v: unknown) => (typeof v === 'string' ? v : undefined)

/** Read one object defensively: an editor's client can put anything into the doc. */
export function readObj(id: string, m: Y.Map<unknown>): Obj | null {
  if (!(m instanceof Y.Map)) return null
  const type = m.get('type') as ObjType
  if (!TYPES.includes(type)) return null
  const [w, h] = DEFAULT_SIZE[type]
  const o: Obj = {
    id, type, x: num(m.get('x'), 0), y: num(m.get('y'), 0), w: num(m.get('w'), w), h: num(m.get('h'), h),
    text: String(m.get('text') ?? ''), z: num(m.get('z'), 0),
  }
  for (const k of ['color', 'from', 'to'] as const) { const v = str(m.get(k)); if (v) o[k] = v }
  return o
}

export function readAll(doc: Y.Doc): Obj[] {
  const out: Obj[] = []
  objectsOf(doc).forEach((m, id) => { const o = readObj(id, m); if (o) out.push(o) })
  return out
}

/** Create an object. A no-op if the id exists, so a retried request cannot duplicate it. */
export function createObj(doc: Y.Doc, o: Partial<Obj> & { id: string; type: ObjType }) {
  const objects = objectsOf(doc)
  if (objects.has(o.id)) return
  const [w, h] = DEFAULT_SIZE[o.type]
  const m = new Y.Map<unknown>()
  const full = { x: 0, y: 0, w, h, z: o.type === 'frame' ? -1 : Date.now() / 1000, ...o }
  m.set('type', o.type)
  for (const k of FIELDS) if (full[k] !== undefined) m.set(k, full[k])
  m.set('text', new Y.Text(o.text ?? ''))
  objects.set(o.id, m)
}

/** Replace only the part of a Y.Text that differs, so other people's concurrent typing survives. */
export function setText(t: Y.Text, next: string) {
  const prev = t.toString()
  if (prev === next) return
  let a = 0
  while (a < prev.length && a < next.length && prev[a] === next[a]) a++
  let b = 0
  while (b < prev.length - a && b < next.length - a && prev[prev.length - 1 - b] === next[next.length - 1 - b]) b++
  if (prev.length - a - b) t.delete(a, prev.length - a - b)
  if (next.length - a - b) t.insert(a, next.slice(a, next.length - b))
}

export function patchObj(doc: Y.Doc, id: string, f: Fields): boolean {
  const m = objectsOf(doc).get(id)
  if (!m) return false
  for (const k of FIELDS) if (f[k] !== undefined && m.get(k) !== f[k]) m.set(k, f[k])
  if (f.text !== undefined) {
    const t = m.get('text')
    if (t instanceof Y.Text) setText(t, f.text)
    else m.set('text', new Y.Text(f.text))
  }
  return true
}

/** Delete objects, plus connectors attached to them. */
export function deleteObjs(doc: Y.Doc, ids: Iterable<string>) {
  const objects = objectsOf(doc)
  const gone = new Set(ids)
  objects.forEach((m, id) => {
    if (m.get('type') === 'connector' && (gone.has(m.get('from') as string) || gone.has(m.get('to') as string))) gone.add(id)
  })
  gone.forEach(id => objects.has(id) && objects.delete(id))
}

/** Version restore: a forward edit that turns the current board into `target`. */
export function replaceAll(doc: Y.Doc, target: Obj[]) {
  const objects = objectsOf(doc)
  const want = new Map(target.map(o => [o.id, o]))
  for (const id of [...objects.keys()]) if (!want.has(id)) objects.delete(id)
  for (const o of target) {
    const m = objects.get(o.id)
    // Optional fields absent in the version must be cleared, which patchObj does not do.
    if (m) { patchObj(doc, o.id, o); for (const k of ['color', 'from', 'to'] as const) if (!o[k] && m.has(k)) m.delete(k) }
    else createObj(doc, o)
  }
}

// ---- AI edits -------------------------------------------------------------------------------
// An AI edit is written by the server, so it is in no browser's undo stack. Its own inverse is
// therefore stored in the doc next to it, which lets any editor undo or redo it, on any device.

export type AiPlan = { create: (Partial<Obj> & { id: string; type: ObjType })[]; update: { id: string; fields: Fields }[] }

/** Apply an AI result once. Keyed by job id: a worker retry after a crash changes nothing. */
export function applyAi(doc: Y.Doc, jobId: string, meta: Pick<AiEdit, 'label' | 'by' | 'byName'>, plan: AiPlan): boolean {
  if (aiOf(doc).has(jobId)) return false
  const moved: AiEdit['moved'] = {}
  for (const u of plan.update) {
    const m = objectsOf(doc).get(u.id)
    if (!m) continue // deleted by someone while the AI was thinking
    const before: Record<string, unknown> = {}
    for (const k of Object.keys(u.fields)) before[k] = k === 'text' ? String(m.get(k) ?? '') : m.get(k)
    moved[u.id] = { before: before as Fields, after: u.fields }
    patchObj(doc, u.id, u.fields)
  }
  for (const o of plan.create) createObj(doc, o)
  aiOf(doc).set(jobId, { ...meta, at: Date.now(), created: plan.create.map(o => o.id), moved })
  return true
}

function moveBetween(doc: Y.Doc, moved: AiEdit['moved'], a: 'before' | 'after', b: 'before' | 'after') {
  for (const [id, m] of Object.entries(moved)) {
    const cur = objectsOf(doc).get(id)
    if (!cur) continue
    // Only revert values nobody has touched since: a human's later move wins.
    const same = Object.entries(m[a]).every(([k, v]) => (k === 'text' ? String(cur.get(k) ?? '') : cur.get(k)) === v)
    if (same) patchObj(doc, id, m[b])
  }
}

export function undoAi(doc: Y.Doc, jobId: string): boolean {
  const e = aiOf(doc).get(jobId)
  if (!e || aiStateOf(doc).get(jobId)?.undone) return false
  const objects = objectsOf(doc)
  const saved = e.created.flatMap(id => { const m = objects.get(id); const o = m && readObj(id, m); return o ? [o] : [] })
  moveBetween(doc, e.moved, 'after', 'before')
  deleteObjs(doc, e.created)
  aiStateOf(doc).set(jobId, { undone: true, saved })
  return true
}

export function redoAi(doc: Y.Doc, jobId: string): boolean {
  const e = aiOf(doc).get(jobId), s = aiStateOf(doc).get(jobId)
  if (!e || !s?.undone) return false
  for (const o of s.saved) createObj(doc, o)
  moveBetween(doc, e.moved, 'before', 'after')
  aiStateOf(doc).set(jobId, { undone: false, saved: [] })
  return true
}

// ---- Geometry -------------------------------------------------------------------------------
export type Box = { x: number; y: number; w: number; h: number }
export function bounds(boxes: Box[]): Box | null {
  if (!boxes.length) return null
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity
  for (const b of boxes) {
    x1 = Math.min(x1, b.x, b.x + b.w); y1 = Math.min(y1, b.y, b.y + b.h)
    x2 = Math.max(x2, b.x, b.x + b.w); y2 = Math.max(y2, b.y, b.y + b.h)
  }
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 }
}
export const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/** Endpoints of a connector: clipped to the shapes it joins, or its own free ends. */
export function ends(c: Obj, get: (id: string) => Obj | undefined): [number, number, number, number] {
  const a = c.from ? get(c.from) : undefined, b = c.to ? get(c.to) : undefined
  const mid = (o: Obj): [number, number] => [o.x + o.w / 2, o.y + o.h / 2]
  const p: [number, number] = a ? mid(a) : [c.x, c.y]
  const q: [number, number] = b ? mid(b) : [c.x + c.w, c.y + c.h]
  const clip = (o: Obj, [cx, cy]: [number, number], [tx, ty]: [number, number]): [number, number] => {
    const dx = tx - cx, dy = ty - cy
    if (!dx && !dy) return [cx, cy]
    const rx = o.w / 2 + 4, ry = o.h / 2 + 4
    const s = o.type === 'ellipse' ? 1 / Math.hypot(dx / rx, dy / ry) : Math.min(rx / Math.abs(dx || 1e-9), ry / Math.abs(dy || 1e-9))
    return s >= 1 ? [cx, cy] : [cx + dx * s, cy + dy * s]
  }
  const s = a ? clip(a, p, q) : p, e = b ? clip(b, q, p) : q
  return [s[0], s[1], e[0], e[1]]
}
