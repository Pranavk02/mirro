// Turns validated AI output into board geometry. Pure functions: the model never picks coordinates.
import { bounds, newId, overlaps, type AiPlan, type Box, type Obj, type ObjType } from '../shared/board.ts'

type New = AiPlan['create'][number]
const COLORS = ['yellow', 'blue', 'green', 'pink', 'purple', 'orange']

/** `want` if that area is empty, otherwise the space to the right of everything. */
export function freeSpot(want: Box, others: Obj[]): { x: number; y: number } {
  const solid = others.filter(o => o.type !== 'connector')
  if (!solid.some(o => overlaps(want, o))) return want
  const b = bounds(solid)!
  return { x: b.x + b.w + 120, y: b.y }
}

export type Themes = { themes: { label: string; notes: string[] }[] }
/** Each theme becomes a labelled frame with its notes in a grid. Every note is placed exactly once. */
export function clusterPlan(all: Obj[], ids: string[], t: Themes): AiPlan {
  const notes = new Map(all.filter(o => ids.includes(o.id)).map(o => [o.id, o]))
  const left = new Set(notes.keys())
  const groups = t.themes.map(g => ({ label: g.label.slice(0, 80), notes: g.notes.filter(id => left.delete(id)) })).filter(g => g.notes.length)
  if (left.size) groups.push({ label: 'Other', notes: [...left] })
  const GAP = 20, PAD = 30, TOP = 60, W = 180
  const boxes = groups.map(g => {
    const cols = Math.min(3, Math.ceil(Math.sqrt(g.notes.length)))
    const cw = Math.max(W, ...g.notes.map(id => notes.get(id)!.w)), ch = Math.max(W, ...g.notes.map(id => notes.get(id)!.h))
    return { ...g, cols, cw, ch, w: PAD * 2 + cols * (cw + GAP) - GAP, h: TOP + PAD + Math.ceil(g.notes.length / cols) * (ch + GAP) - GAP }
  })
  // Shelf packing: frames flow left to right in rows.
  const perRow = Math.ceil(Math.sqrt(boxes.length))
  const at: { x: number; y: number }[] = []
  let x = 0, y = 0, rowH = 0, W0 = 0
  boxes.forEach((b, i) => {
    if (i && i % perRow === 0) { x = 0; y += rowH + 60; rowH = 0 }
    at.push({ x, y }); x += b.w + 60; rowH = Math.max(rowH, b.h); W0 = Math.max(W0, x - 60)
  })
  const start = bounds([...notes.values()])!
  const o = freeSpot({ x: start.x, y: start.y, w: W0, h: y + rowH }, all.filter(v => !notes.has(v.id)))
  const plan: AiPlan = { create: [], update: [] }
  boxes.forEach((b, i) => {
    const fx = o.x + at[i]!.x, fy = o.y + at[i]!.y
    plan.create.push({ id: newId(), type: 'frame', x: fx, y: fy, w: b.w, h: b.h, text: b.label, color: COLORS[i % COLORS.length] })
    b.notes.forEach((id, k) => plan.update.push({ id, fields: { x: fx + PAD + (k % b.cols) * (b.cw + GAP), y: fy + TOP + Math.floor(k / b.cols) * (b.ch + GAP) } }))
  })
  return plan
}

export type Diagram = { title: string; nodes: { id: string; label: string; kind: string }[]; edges: { from: string; to: string; label: string }[] }
const KIND: Record<string, [ObjType, string]> = {
  actor: ['ellipse', 'yellow'], client: ['rect', 'yellow'], service: ['rect', 'blue'], database: ['ellipse', 'green'],
  cache: ['ellipse', 'orange'], queue: ['rect', 'purple'], external: ['rect', 'gray'], step: ['rect', 'blue'], decision: ['ellipse', 'pink'],
}
/** Layered left-to-right layout: rank by longest path, then order each layer to reduce crossings. */
export function diagramPlan(all: Obj[], d: Diagram, at?: { x: number; y: number }): AiPlan {
  const nodes = [...new Map(d.nodes.map(n => [n.id, n])).values()]
  const has = new Set(nodes.map(n => n.id))
  const edges = d.edges.filter(e => has.has(e.from) && has.has(e.to) && e.from !== e.to)
  const out = new Map(nodes.map(n => [n.id, [] as string[]]))
  for (const e of edges) out.get(e.from)!.push(e.to)
  // Drop back edges for ranking only, so cycles cannot loop forever.
  const state = new Map<string, 1 | 2>(), order: string[] = [], back = new Set<string>()
  const visit = (v: string) => {
    state.set(v, 1)
    for (const w of out.get(v)!) { if (state.get(w) === 1) back.add(`${v}>${w}`); else if (!state.has(w)) visit(w) }
    state.set(v, 2); order.unshift(v)
  }
  nodes.forEach(n => state.has(n.id) || visit(n.id))
  const rank = new Map(nodes.map(n => [n.id, 0]))
  for (const v of order) for (const w of out.get(v)!) if (!back.has(`${v}>${w}`)) rank.set(w, Math.max(rank.get(w)!, rank.get(v)! + 1))
  const layers: string[][] = []
  for (const n of nodes) (layers[rank.get(n.id)!] ??= []).push(n.id)
  const near = new Map(nodes.map(n => [n.id, edges.flatMap(e => e.from === n.id ? [e.to] : e.to === n.id ? [e.from] : [])]))
  for (let pass = 0; pass < 4; pass++) for (let i = 1; i < layers.length; i++) {
    const L = pass % 2 ? layers.length - 1 - i : i, ref = layers[pass % 2 ? L + 1 : L - 1]!
    const score = (id: string, own: number) => { const p = near.get(id)!.map(v => ref.indexOf(v)).filter(v => v >= 0); return p.length ? p.reduce((a, b) => a + b) / p.length : own }
    layers[L] = layers[L]!.map((id, k) => [score(id, k), id] as const).sort((a, b) => a[0] - b[0]).map(v => v[1])
  }
  const W = 190, H = 96, GX = 150, GY = 56, PAD = 50, TOP = 80
  const tall = Math.max(...layers.map(l => l.length))
  const size = { w: PAD * 2 + layers.length * (W + GX) - GX, h: TOP + PAD + tall * (H + GY) - GY }
  const b = bounds(all)
  const o = freeSpot({ ...(at ? { x: at.x - size.w / 2, y: at.y - size.h / 2 } : b ? { x: b.x + b.w + 120, y: b.y } : { x: 0, y: 0 }), ...size }, all)
  const ids = new Map(nodes.map(n => [n.id, newId()]))
  const create: New[] = [{ id: newId(), type: 'frame', ...o, ...size, text: d.title.slice(0, 120) }]
  layers.forEach((l, i) => l.forEach((id, k) => {
    const n = nodes.find(v => v.id === id)!, [type, color] = KIND[n.kind] ?? KIND.service!
    create.push({ id: ids.get(id)!, type, color, text: n.label.slice(0, 200), w: W, h: H, x: o.x + PAD + i * (W + GX), y: o.y + TOP + ((tall - l.length) / 2 + k) * (H + GY) })
  }))
  for (const e of edges) create.push({ id: newId(), type: 'connector', x: o.x, y: o.y, w: 0, h: 0, from: ids.get(e.from)!, to: ids.get(e.to)!, text: e.label.slice(0, 60) })
  return { create, update: [] }
}

export type Summary = { title: string; summary: string; key_points: string[]; action_items: { task: string; owner: string }[]; open_questions: string[] }
/** Summary text on the left, one sticky per action item on the right, all inside a frame. */
export function summaryPlan(all: Obj[], s: Summary): AiPlan {
  const list = (h: string, v: string[]) => v.length ? `\n\n${h}\n${v.map(p => `• ${p}`).join('\n')}` : ''
  const text = s.summary + list('Key points', s.key_points) + list('Open questions', s.open_questions)
  const lines = text.split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 58)), 0)
  const items = s.action_items.slice(0, 12), rows = Math.ceil(items.length / 2)
  const TW = 500, th = lines * 25 + 30, h = 70 + Math.max(th, 50 + rows * 200) + 30, w = items.length ? TW + 500 : TW + 60
  const b = bounds(all)
  const o = b ? { x: b.x + b.w + 120, y: b.y } : { x: 0, y: 0 }
  return {
    update: [], create: [
      { id: newId(), type: 'frame', ...o, w, h, text: s.title.slice(0, 120) },
      { id: newId(), type: 'text', x: o.x + 30, y: o.y + 70, w: TW, h: th, text },
      ...(items.length ? [{ id: newId(), type: 'text', x: o.x + TW + 70, y: o.y + 70, w: 380, h: 40, text: 'Action items' } satisfies New] : []),
      ...items.map((a, i): New => ({ id: newId(), type: 'sticky', color: 'green', w: 180, h: 180, x: o.x + TW + 70 + (i % 2) * 200, y: o.y + 120 + Math.floor(i / 2) * 200, text: a.owner ? `${a.task}\n\n${a.owner}` : a.task })),
    ],
  }
}
