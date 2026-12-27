import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type PointerEvent as RPE } from 'react'
import { MessageSquare } from 'lucide-react'
import { bounds, DEFAULT_SIZE, ends, newId, overlaps, setText, type Box, type Fields, type Obj, type ObjType } from '../../shared/board.ts'
import type { Comment } from './api.ts'
import { BoardStore, useCell } from './store.ts'
import { fontSize, paint } from './style.ts'
import type { Tool, View } from './board.tsx'

const useObj = (s: BoardStore, id: string) => useSyncExternalStore(useCallback(f => s.subscribe(id, f), [s, id]), () => s.objs.get(id))

const Shape = memo(function Shape({ s, id }: { s: BoardStore; id: string }) {
  const o = useObj(s, id)
  const editing = useSyncExternalStore(s.editing.on, () => s.editing.v === id)
  if (!o) return null
  const [fill, edge] = paint(o)
  const style = {
    left: o.x, top: o.y, width: o.w, height: o.h, fontSize: fontSize(o),
    ...(o.type === 'text' ? {} : o.type === 'frame' ? { borderColor: o.color ? edge : '#a9b6bb' } : { background: fill, borderColor: edge }),
  }
  return <div className={`obj ${o.type}`} data-id={id} data-type={o.type} style={style}>
    {editing ? <Editor s={s} id={id} multiline={o.type !== 'frame'} />
      : o.type === 'frame' ? <div className="frame-title">{o.text || 'Frame'}</div>
      : <div className="label">{o.text || (o.type === 'text' ? <i>Text</i> : null)}</div>}
  </div>
})

const Connector = memo(function Connector({ s, id }: { s: BoardStore; id: string }) {
  const o = useObj(s, id)
  const editing = useSyncExternalStore(s.editing.on, () => s.editing.v === id)
  const on = useSyncExternalStore(s.selection.on, () => s.selection.v.has(id))
  if (!o) return null
  const [x1, y1, x2, y2] = ends(o, i => s.objs.get(i)), mx = (x1 + x2) / 2, my = (y1 + y2) / 2
  const w = Math.max(24, o.text.length * 7.4 + 12)
  return <g data-id={id} data-type="connector" className={on ? 'conn on' : 'conn'}>
    <path className="hit" d={`M${x1} ${y1}L${x2} ${y2}`} />
    <path className="line" d={`M${x1} ${y1}L${x2} ${y2}`} markerEnd={on ? 'url(#arrow-on)' : 'url(#arrow)'} />
    {editing ? <foreignObject x={mx - 90} y={my - 16} width={180} height={32}><Editor s={s} id={id} multiline={false} /></foreignObject>
      : o.text && <><rect x={mx - w / 2} y={my - 11} width={w} height={22} rx={5} /><text x={mx} y={my + 4.5}>{o.text}</text></>}
  </g>
})

/** Text box bound to the object's Y.Text: other people's typing is merged in while you type. */
function Editor({ s, id, multiline }: { s: BoardStore; id: string; multiline: boolean }) {
  const ref = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const el = ref.current!, t = s.text(id)
    if (!t) return
    el.value = t.toString()
    s.step()
    el.focus({ preventScroll: true }); el.select()
    let pause = 0
    const input = () => { s.edit(() => setText(t, el.value)); clearTimeout(pause); pause = window.setTimeout(() => s.step(), 1200) }
    const remote = (e: { delta: { retain?: number; insert?: unknown; delete?: number }[]; transaction: { local: boolean } }) => {
      if (el.value === t.toString()) return
      // Shift the caret by whatever was inserted or removed before it.
      const shift = (pos: number) => {
        let i = 0, p = pos
        for (const d of e.delta) {
          if (d.retain) i += d.retain
          else if (typeof d.insert === 'string') { if (i < p) p += d.insert.length; i += d.insert.length }
          else if (d.delete && i < p) p -= Math.min(d.delete, p - i)
        }
        return p
      }
      const a = shift(el.selectionStart), b = shift(el.selectionEnd)
      el.value = t.toString()
      el.setSelectionRange(a, b)
    }
    el.addEventListener('input', input); t.observe(remote)
    return () => { clearTimeout(pause); el.removeEventListener('input', input); t.unobserve(remote); s.step() }
  }, [s, id])
  return <textarea ref={ref} aria-label="Object text" spellCheck={false} maxLength={20000} onPointerDown={e => e.stopPropagation()} onBlur={() => { if (s.editing.v === id) s.editing.set(null) }}
    onKeyDown={e => {
      e.stopPropagation()
      const mod = e.metaKey || e.ctrlKey
      if (e.key === 'Escape' || (e.key === 'Enter' && (!multiline || mod))) { e.preventDefault(); s.editing.set(null) }
      else if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) s.redo(); else s.undo() }
    }} />
}

type Corner = 'nw' | 'ne' | 'sw' | 'se' | 'n' | 's' | 'e' | 'w'
type Gesture =
  | { k: 'pan'; sx: number; sy: number; vx: number; vy: number }
  | { k: 'move'; x: number; y: number; from: Map<string, { x: number; y: number }>; moved: boolean; clicked: string }
  | { k: 'resize'; c: Corner; box: Box; from: Map<string, Obj>; ratio: boolean }
  | { k: 'marquee'; x: number; y: number; base: ReadonlySet<string>; clicked?: string; moved: boolean }
  | { k: 'draw'; type: ObjType; x: number; y: number; moved: boolean; target?: string }

export function Canvas({ s, view, tool, setTool, comments, openThread }: {
  s: BoardStore; view: View; tool: Tool; setTool: (t: Tool) => void; comments: Comment[]; openThread: (objectId: string) => void
}) {
  const grid = useRef<HTMLDivElement>(null), root = useRef<HTMLDivElement>(null), world = useRef<HTMLDivElement>(null), over = useRef<HTMLDivElement>(null)
  const lists = useCell(s.lists), role = useCell(s.role)
  const [ghost, setGhost] = useState<(Box & { k: 'marquee' | ObjType }) | null>(null)
  const g = useRef<Gesture | null>(null), touches = useRef(new Map<number, { x: number; y: number }>()), pinch = useRef<{ d: number; x: number; y: number } | null>(null)
  const space = useRef(false), last = useRef<{ x: number; y: number; shift: boolean } | null>(null), raf = useRef(0), sent = useRef(0)
  const editable = role === 'owner' || role === 'editor'

  // Pan and zoom write transforms directly. No object re-renders.
  useLayoutEffect(() => {
    let idle = 0
    let previous: typeof view.v | undefined
    const refreshVisible = () => {
      const v = view.v
      const layer = world.current!
      const width = root.current!.clientWidth, height = root.current!.clientHeight
      previous = v
      const windowBox = { x: (-v.x - 500) / v.z, y: (-v.y - 500) / v.z, w: (width + 1000) / v.z, h: (height + 1000) / v.z }
      for (const child of layer.children) {
        if (!(child instanceof HTMLDivElement)) continue
        const o = s.objs.get(child.dataset.id!)
        if (!o) continue
        const hidden = s.objs.size > 500 && o.type !== 'text' && o.type !== 'frame' && s.editing.v !== o.id && !overlaps(windowBox, o)
        if (child.hidden !== hidden) child.hidden = hidden
      }
    }
    const apply = () => {
      const { x, y, z } = view.v, t = `translate(${x}px,${y}px) scale(${z})`
      if (!previous || previous.z !== z || Math.abs(previous.x - x) > 350 || Math.abs(previous.y - y) > 350) refreshVisible()
      world.current!.classList.toggle('overview', z < 0.2)
      world.current!.style.transform = t; over.current!.style.transform = t
      over.current!.style.setProperty('--iz', String(1 / z))
      const step = 28 * z * (z < 0.35 ? 4 : z < 0.7 ? 2 : 1)
      grid.current!.style.backgroundSize = `${step}px ${step}px`
      // Translate a cached tile layer instead of repainting the gradient on every pan.
      grid.current!.style.transform = `translate3d(${(x + 180) % step}px,${(y + 180) % step}px,0)`
      // Keep the painted layer while moving, then let the browser redraw it sharp.
      world.current!.style.willChange = 'transform'
      clearTimeout(idle); idle = window.setTimeout(() => { if (world.current) world.current.style.willChange = '' }, 180)
    }
    apply()
    const off = view.on(apply)
    const offMove = s.moved.on(() => { if (s.objs.size > 500) refreshVisible() })
    window.addEventListener('resize', refreshVisible)
    return () => { off(); offMove(); window.removeEventListener('resize', refreshVisible); clearTimeout(idle) }
  }, [view, s, lists])

  const at = (cx: number, cy: number) => { const r = root.current!.getBoundingClientRect(), v = view.v; return { x: (cx - r.left - v.x) / v.z, y: (cy - r.top - v.y) / v.z } }

  useEffect(() => {
    const el = root.current!
    const wheel = (e: WheelEvent) => {
      e.preventDefault()
      const v = view.v, k = e.deltaMode === 1 ? 20 : 1
      if (e.ctrlKey || e.metaKey) { const r = el.getBoundingClientRect(); view.zoom(v.z * Math.exp(-Math.max(-60, Math.min(60, e.deltaY * k)) * 0.01), e.clientX - r.left, e.clientY - r.top) }
      else view.set({ ...v, x: v.x - (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * k, y: v.y - (e.shiftKey && !e.deltaX ? 0 : e.deltaY) * k })
    }
    const key = (e: KeyboardEvent) => { if (e.code === 'Space' && !(e.target as HTMLElement).closest('input,textarea,button,select')) { space.current = e.type === 'keydown'; el.classList.toggle('grab', space.current); e.preventDefault() } }
    el.addEventListener('wheel', wheel, { passive: false }); addEventListener('keydown', key); addEventListener('keyup', key)
    return () => { el.removeEventListener('wheel', wheel); removeEventListener('keydown', key); removeEventListener('keyup', key) }
  }, [view])

  const hit = (e: { target: EventTarget }) => (e.target as Element).closest?.('[data-id]')?.getAttribute('data-id') ?? undefined

  function down(e: RPE) {
    if (e.button === 2) return
    if (e.pointerType === 'touch') {
      touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
      if (touches.current.size === 2) { g.current = null; setGhost(null); pinch.current = null; return }
    }
    if (s.editing.v) s.editing.set(null)
    root.current!.setPointerCapture(e.pointerId)
    root.current!.focus({ preventScroll: true })
    const p = at(e.clientX, e.clientY), id = hit(e), corner = (e.target as HTMLElement).dataset?.corner as Corner | undefined
    if (e.button === 1 || space.current || tool === 'hand') { g.current = { k: 'pan', sx: e.clientX, sy: e.clientY, vx: view.v.x, vy: view.v.y }; return }
    if (tool !== 'select' && editable) { g.current = { k: 'draw', type: tool, ...p, moved: false }; return }
    if (corner && editable) {
      const from = new Map([...s.selection.v].flatMap(i => { const o = s.objs.get(i); return o && (o.type !== 'connector') ? [[i, o] as const] : [] }))
      s.step()
      g.current = { k: 'resize', c: corner, box: bounds([...from.values()])!, from, ratio: e.shiftKey }
      return
    }
    const o = id ? s.objs.get(id) : undefined, sel = s.selection.v
    // An unselected frame acts like empty canvas when dragged, so you can box-select inside it. Its title drags it.
    const throughFrame = o?.type === 'frame' && !sel.has(o.id) && !(e.target as HTMLElement).closest('.frame-title')
    if (!o || throughFrame) {
      if (!e.shiftKey && !throughFrame) s.selection.set(new Set())
      g.current = { k: 'marquee', ...p, base: e.shiftKey ? sel : new Set(), clicked: o?.id, moved: false }
      return
    }
    if (e.shiftKey) { const n = new Set(sel); if (!n.delete(o.id)) n.add(o.id); s.selection.set(n) }
    else if (!sel.has(o.id)) s.selection.set(new Set([o.id]))
    if (!editable) return
    const from = new Map<string, { x: number; y: number }>()
    for (const i of s.selection.v) {
      const v = s.objs.get(i)
      if (!v) continue
      from.set(i, v)
      // A frame carries what is inside it.
      if (v.type === 'frame') for (const c of s.objs.values()) if (c.id !== i && c.x >= v.x && c.y >= v.y && c.x + c.w <= v.x + v.w && c.y + c.h <= v.y + v.h) from.set(c.id, c)
    }
    s.step()
    g.current = { k: 'move', ...p, from, moved: false, clicked: o.id }
  }

  function move(e: RPE) {
    const now = performance.now()
    if (now - sent.current > 45 && e.pointerType !== 'touch') { sent.current = now; s.awareness.setLocalStateField('cursor', at(e.clientX, e.clientY)) }
    if (touches.current.has(e.pointerId)) {
      touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
      if (touches.current.size === 2) {
        const [a, b] = [...touches.current.values()] as [{ x: number; y: number }, { x: number; y: number }], r = root.current!.getBoundingClientRect()
        const n = { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2 - r.left, y: (a.y + b.y) / 2 - r.top }, p = pinch.current
        if (p) { view.set({ ...view.v, x: view.v.x + n.x - p.x, y: view.v.y + n.y - p.y }); view.zoom(view.v.z * n.d / p.d, n.x, n.y) }
        pinch.current = n
        return
      }
    }
    if (!g.current) return
    last.current = { x: e.clientX, y: e.clientY, shift: e.shiftKey }
    raf.current ||= requestAnimationFrame(drag)
  }

  function drag() {
    raf.current = 0
    const q = g.current, l = last.current
    if (!q || !l) return
    last.current = null
    if (q.k === 'pan') return view.set({ ...view.v, x: q.vx + l.x - q.sx, y: q.vy + l.y - q.sy })
    const p = at(l.x, l.y), dx = p.x - ('x' in q ? q.x : 0), dy = p.y - ('y' in q ? q.y : 0)
    if ('moved' in q && !q.moved) { if (Math.hypot(dx, dy) * view.v.z < 4) return; q.moved = true }
    if (q.k === 'move') s.patch([...q.from].map(([id, o]) => [id, { x: Math.round(o.x + dx), y: Math.round(o.y + dy) }]))
    else if (q.k === 'resize') {
      const b = q.box, west = q.c.includes('w'), north = q.c.includes('n')
      let w = q.c === 'n' || q.c === 's' ? b.w : Math.max(20, west ? b.x + b.w - p.x : p.x - b.x)
      let h = q.c === 'e' || q.c === 'w' ? b.h : Math.max(20, north ? b.y + b.h - p.y : p.y - b.y)
      if (l.shift && q.c.length === 2) { const k = Math.max(w / b.w, h / b.h); w = b.w * k; h = b.h * k }
      const ox = west ? b.x + b.w - w : b.x, oy = north ? b.y + b.h - h : b.y, kx = w / (b.w || 1), ky = h / (b.h || 1)
      s.patch([...q.from].map(([id, o]): [string, Fields] => [id, { x: Math.round(ox + (o.x - b.x) * kx), y: Math.round(oy + (o.y - b.y) * ky), w: Math.max(10, Math.round(o.w * kx)), h: Math.max(10, Math.round(o.h * ky)) }]))
    } else if (q.k === 'marquee') {
      const box = { x: Math.min(q.x, p.x), y: Math.min(q.y, p.y), w: Math.abs(dx), h: Math.abs(dy) }
      setGhost({ k: 'marquee', ...box })
      const n = new Set(q.base)
      for (const o of s.objs.values()) {
        if (o.type === 'connector') { const [x1, y1, x2, y2] = ends(o, i => s.objs.get(i)); if (overlaps(bounds([{ x: x1, y: y1, w: x2 - x1 || 1, h: y2 - y1 || 1 }])!, box)) n.add(o.id) }
        else if (o.type === 'frame' ? o.x >= box.x && o.y >= box.y && o.x + o.w <= box.x + box.w && o.y + o.h <= box.y + box.h : overlaps(o, box)) n.add(o.id)
      }
      s.selection.set(n)
    } else if (q.k === 'draw') setGhost(q.type === 'connector' ? { k: 'connector', x: q.x, y: q.y, w: dx, h: dy } : { k: q.type, x: Math.min(q.x, p.x), y: Math.min(q.y, p.y), w: Math.abs(dx), h: Math.abs(dy) })
  }

  const shapeAt = (p: { x: number; y: number }) => { const l = s.lists.v; for (const id of [...l.items].reverse()) { const o = s.objs.get(id)!; if (o && p.x >= o.x && p.x <= o.x + o.w && p.y >= o.y && p.y <= o.y + o.h) return id } }

  function up(e: RPE) {
    touches.current.delete(e.pointerId); if (touches.current.size < 2) pinch.current = null
    if (raf.current) { cancelAnimationFrame(raf.current); drag() }
    const q = g.current
    g.current = null; setGhost(null)
    if (!q) return
    const p = at(e.clientX, e.clientY)
    if (q.k === 'marquee' && !q.moved) s.selection.set(q.clicked ? new Set([...q.base, q.clicked]) : q.base)
    else if (q.k === 'move' && !q.moved && !e.shiftKey && s.selection.v.size > 1) s.selection.set(new Set([q.clicked]))
    else if (q.k === 'draw') {
      const id = newId()
      let o: Parameters<BoardStore['create']>[0][number]
      if (q.type === 'connector') {
        const from = shapeAt(q), to = shapeAt(p)
        if (!q.moved || (from && from === to)) return // a connector needs two ends
        o = { id, type: 'connector', x: q.x, y: q.y, w: p.x - q.x, h: p.y - q.y, ...(from ? { from } : {}), ...(to ? { to } : {}) }
      } else {
        const [dw, dh] = DEFAULT_SIZE[q.type], big = q.moved && Math.abs(p.x - q.x) > 24 && Math.abs(p.y - q.y) > 16
        const w = big ? Math.abs(p.x - q.x) : dw, h = big ? Math.abs(p.y - q.y) : dh
        o = { id, type: q.type, w: Math.round(w), h: Math.round(h), x: Math.round(big ? Math.min(q.x, p.x) : q.x - w / 2), y: Math.round(big ? Math.min(q.y, p.y) : q.y - h / 2) }
      }
      s.step(); s.create([o]); s.selection.set(new Set([id])); setTool('select')
      if (q.type !== 'connector') setTimeout(() => s.editing.set(id))
    }
    s.step()
  }

  return <div ref={root} className={`canvas tool-${editable || tool === 'hand' ? tool : 'select'}`} tabIndex={0} aria-label="Board canvas" data-testid="canvas"
    onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
    onPointerLeave={() => s.awareness.setLocalStateField('cursor', null)}
    onDoubleClick={e => {
      if (!editable || tool !== 'select') return
      // Pointer capture retargets the event to the canvas, so look up what is under the cursor.
      const id = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-id]')?.getAttribute('data-id')
      if (id && s.objs.get(id)?.type !== 'frame') return s.editing.set(id)
      if (id && document.elementFromPoint(e.clientX, e.clientY)?.closest('.frame-title')) return s.editing.set(id)
      const p = at(e.clientX, e.clientY), n = newId()
      s.step(); s.create([{ id: n, type: 'sticky', x: Math.round(p.x - 90), y: Math.round(p.y - 90) }]); s.selection.set(new Set([n])); setTimeout(() => s.editing.set(n))
    }}>
    <div ref={grid} className="canvas-grid" aria-hidden="true" />
    <div ref={world} className="world">
      {lists.frames.map(id => <Shape key={id} s={s} id={id} />)}
      <svg className="wires">
        <defs>{['arrow', 'arrow-on'].map(i => <marker key={i} id={i} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" /></marker>)}</defs>
        {lists.connectors.map(id => <Connector key={id} s={s} id={id} />)}
      </svg>
      {lists.items.map(id => <Shape key={id} s={s} id={id} />)}
    </div>
    <div ref={over} className="over">
      <Pins s={s} comments={comments} open={openThread} />
      <Handles s={s} editable={editable} />
      <Peers s={s} />
      {ghost && (ghost.k === 'connector' ? <svg className="wires"><path className="ghost-line" d={`M${ghost.x} ${ghost.y}l${ghost.w} ${ghost.h}`} /></svg>
        : <div className={ghost.k === 'marquee' ? 'marquee' : 'ghost'} style={{ left: ghost.x, top: ghost.y, width: ghost.w, height: ghost.h }} />)}
    </div>
  </div>
}

function Handles({ s, editable }: { s: BoardStore; editable: boolean }) {
  const sel = useCell(s.selection), editing = useCell(s.editing)
  useCell(s.moved)
  const list = [...sel].flatMap(i => { const o = s.objs.get(i); return o && o.type !== 'connector' ? [o] : [] }), b = bounds(list)
  if (!b) return null
  return <>
    {list.length > 1 && list.length < 300 && list.map(o => <div key={o.id} className="outline" style={{ left: o.x, top: o.y, width: o.w, height: o.h }} />)}
    <div className="selbox" data-testid="selection" style={{ left: b.x, top: b.y, width: b.w, height: b.h }}>
      {editable && !editing && (['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'] as const).map(c => <span key={c} data-corner={c} className={`h ${c}`} />)}
    </div>
  </>
}

function Peers({ s }: { s: BoardStore }) {
  const peers = useCell(s.peers)
  useCell(s.moved)
  return <>{peers.map(p => <div key={p.client}>
    {p.sel.slice(0, 50).map(id => { const o = s.objs.get(id); return o && o.type !== 'connector' && <div key={id} className="outline" style={{ left: o.x, top: o.y, width: o.w, height: o.h, borderColor: p.user.color }} /> })}
    {p.cursor && Number.isFinite(p.cursor.x) && <div className="cursor" data-testid="peer-cursor" style={{ transform: `translate(${p.cursor.x}px,${p.cursor.y}px) scale(var(--iz))` }}>
      <svg width="18" height="20" viewBox="0 0 18 20"><path d="M1 1l5.5 17 3-7.2L17 8z" fill={p.user.color} stroke="#fff" strokeWidth="1.5" strokeLinejoin="round" /></svg>
      <span style={{ background: p.user.color }}>{p.user.name}</span>
    </div>}
  </div>)}</>
}

function Pins({ s, comments, open }: { s: BoardStore; comments: Comment[]; open: (id: string) => void }) {
  useCell(s.moved)
  const count = new Map<string, number>()
  for (const c of comments) if (c.object_id && !c.parent_id && !c.resolved) count.set(c.object_id, (count.get(c.object_id) ?? 0) + 1)
  return <>{[...count].map(([id, n]) => {
    const o = s.objs.get(id)
    if (!o) return null
    const [x, y] = o.type === 'connector' ? (([a, b, c, d]) => [(a + c) / 2, (b + d) / 2])(ends(o, i => s.objs.get(i))) as [number, number] : [o.x + o.w, o.y]
    return <button key={id} className="pin" style={{ left: x, top: y }} aria-label={`${n} open comment threads`} onPointerDown={e => e.stopPropagation()} onClick={() => open(id)}><MessageSquare size={13} />{n}</button>
  })}</>
}
