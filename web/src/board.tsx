import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUpRight, Bell, BringToFront, ChevronLeft, Circle, CloudOff, Copy, Download, Frame, Hand, History, LayoutTemplate, LoaderCircle, Maximize,
  MessageSquare, Mic, Minus, MousePointer2, Plus, Redo2, SendToBack, Share2, Sparkles, Square, StickyNote, Trash2, Type, Undo2, Check, Boxes,
} from 'lucide-react'
import { aiOf, aiStateOf, bounds, newId, type Fields, type Obj, type ObjType } from '../../shared/board.ts'
import { TEMPLATES, type TemplateId } from '../../shared/templates.ts'
import { api, ApiError, type Comment, type Job, type Meta, type Notif } from './api.ts'
import { Canvas } from './canvas.tsx'
import { AiPanel, CommentsPanel, HistoryPanel, ShareDialog } from './panels.tsx'
import { BoardStore, Cell, useCell } from './store.ts'
import { PALETTE } from './style.ts'
import { go } from './main.tsx'

export type Tool = 'select' | 'hand' | ObjType
type V = { x: number; y: number; z: number }
export class View extends Cell<V> {
  size = () => { const r = document.querySelector('.canvas')?.getBoundingClientRect(); return { w: r?.width ?? innerWidth, h: r?.height ?? innerHeight } }
  zoom(z: number, cx = this.size().w / 2, cy = this.size().h / 2) {
    const v = this.v, n = Math.min(6, Math.max(0.04, z))
    this.set({ z: n, x: cx - (cx - v.x) * n / v.z, y: cy - (cy - v.y) * n / v.z })
  }
  fit(b: { x: number; y: number; w: number; h: number } | null, max = 1) {
    if (!b) return
    const s = this.size(), z = Math.max(0.04, Math.min(max, (s.w - 120) / (b.w || 1), (s.h - 200) / (b.h || 1)))
    this.set({ z, x: s.w / 2 - (b.x + b.w / 2) * z, y: s.h / 2 - (b.y + b.h / 2) * z })
  }
  center() { const s = this.size(); return { x: (s.w / 2 - this.v.x) / this.v.z, y: (s.h / 2 - this.v.y) / this.v.z } }
}

const TOOLS: [Tool, string, string, typeof Hand][] = [
  ['select', 'Select', 'V', MousePointer2], ['hand', 'Pan', 'H', Hand], ['sticky', 'Sticky note', 'N', StickyNote], ['text', 'Text', 'T', Type],
  ['rect', 'Rectangle', 'R', Square], ['ellipse', 'Ellipse', 'O', Circle], ['connector', 'Connector', 'C', ArrowUpRight], ['frame', 'Frame', 'F', Frame],
]

/** Loads the board's details, or the copy saved on this device when there is no network. */
export function BoardPage({ id }: { id: string }) {
  const [meta, setMeta] = useState<Meta | null>(null), [error, setError] = useState<ApiError | null>(null)
  useEffect(() => {
    const key = `meta:${id}`
    api<Meta>('GET', `/boards/${id}`).then(m => { localStorage.setItem(key, JSON.stringify(m)); setMeta(m) }, (e: ApiError) => {
      const saved = localStorage.getItem(key)
      if (e.status === 0 && saved) setMeta(JSON.parse(saved))
      else { if (e.status === 401) return go(`/login?next=${encodeURIComponent(location.pathname)}`); setError(e) }
    })
  }, [id])
  if (error) return <Gone text={error.message} />
  return meta ? <Board key={id} meta={meta} /> : <div className="center"><LoaderCircle className="spin" /></div>
}
const Gone = ({ text }: { text: string }) => <div className="center"><h1>{text}</h1><button className="primary" onClick={() => go('/')}>Go to your boards</button></div>

type Panel = 'comments' | 'history' | 'ai' | null
function Board({ meta }: { meta: Meta }) {
  const id = meta.board.id
  const [s, setStore] = useState<BoardStore | null>(null)
  useEffect(() => { const n = new BoardStore(id, meta.user, meta.role); (window as any).__mirro = n; setStore(n); return () => n.destroy() }, [id, meta])
  return s ? <Room s={s} meta={meta} /> : null
}

function Room({ s, meta }: { s: BoardStore; meta: Meta }) {
  const id = s.id, view = useMemo(() => new View({ x: 0, y: 0, z: 1 }), [])
  const [tool, setTool] = useState<Tool>('select'), [panel, setPanel] = useState<Panel>(null), [thread, setThread] = useState<string | null>(null)
  const [title, setTitle] = useState(meta.board.title), [comments, setComments] = useState<Comment[]>([]), [jobs, setJobs] = useState<Job[]>([]), [notifs, setNotifs] = useState<Notif[]>([])
  const [toast, setToast] = useState<{ text: string; ai?: string } | null>(null), [share, setShare] = useState(false), [menu, setMenu] = useState<string | null>(null), [tick, setTick] = useState(0)
  const status = useCell(s.status), role = useCell(s.role), loaded = useCell(s.loaded), lists = useCell(s.lists), sel = useCell(s.selection), undo = useCell(s.undoState)
  const canEdit = role === 'owner' || role === 'editor', canComment = role !== 'viewer'
  const say = useCallback((text: string, ai?: string) => setToast({ text, ai }), [])
  const guard = useCallback(<T,>(p: Promise<T>) => p.catch((e: Error) => { say(e.message); return undefined }), [say])
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), toast.ai ? 12_000 : 5000); return () => clearTimeout(t) }, [toast])

  const loadComments = useCallback(() => api('GET', `/boards/${id}/comments`).then(r => setComments(r.comments), () => {}), [id])
  const loadNotifs = useCallback(() => api('GET', '/notifications').then(r => setNotifs(r.notifications), () => {}), [])
  const loadJobs = useCallback(() => api('GET', `/boards/${id}/ai`).then(r => setJobs(r.jobs), () => {}), [id])
  useEffect(() => { // also after every reconnect, to catch up on events missed while offline
    if (status !== 'saved') return
    void loadComments(); void loadNotifs(); void loadJobs()
  }, [status === 'saved' || status === 'saving', loadComments, loadNotifs, loadJobs])
  useEffect(() => { void loadComments(); void loadNotifs(); void loadJobs(); const t = setInterval(loadNotifs, 30_000); return () => clearInterval(t) }, [loadComments, loadNotifs, loadJobs])
  useEffect(() => {
    s.onEvent = e => {
      if (e.t === 'comments') void loadComments()
      else if (e.t === 'notify') { if (e.users.includes(s.me.id)) void loadNotifs() }
      else if (e.t === 'job') setJobs(l => [e.job, ...l.filter(j => j.id !== e.job.id)].sort((a, b) => (a.created_at < b.created_at ? 1 : -1)))
      else if (e.t === 'title') setTitle(e.title)
      else setTick(n => n + 1)
    }
    s.onAiEdit = k => { const a = aiOf(s.doc).get(k); if (a) say(a.by === s.me.id ? a.label : `${a.byName} used AI: ${a.label}`, k) }
  }, [s, say, loadComments, loadNotifs])
  useEffect(() => { document.title = `${title} · Mirro` }, [title])

  const fitAll = useCallback(() => view.fit(bounds([...s.objs.values()].filter(o => o.type !== 'connector'))), [s, view])
  const fitted = useRef(false)
  useEffect(() => { if (loaded && !fitted.current && s.objs.size) { fitted.current = true; fitAll() } }, [loaded, lists, s, fitAll])
  const show = (o: string) => { const b = s.objs.get(o); if (b) { s.selection.set(new Set([o])); view.fit({ x: b.x - 200, y: b.y - 150, w: b.w + 400, h: b.h + 300 }) } }
  const openThread = (o: string) => { setThread(o); setPanel('comments') }

  const insert = useCallback((objs: (Partial<Obj> & { id: string; type: ObjType })[]) => { s.step(); s.create(objs); s.step(); s.selection.set(new Set(objs.map(o => o.id))) }, [s])
  const addTemplate = (t: TemplateId) => {
    const o = TEMPLATES[t].build(), b = bounds(o as Obj[])!, all = bounds([...s.objs.values()])
    const dx = all ? all.x + all.w + 160 - b.x : 0, dy = all ? all.y - b.y : 0
    insert(o.map(v => ({ ...v, x: v.x! + dx, y: v.y! + dy })))
    setTimeout(() => view.fit(bounds([...s.selection.v].map(i => s.objs.get(i)!).filter(v => v && v.type !== 'connector'))))
  }
  const clone = useCallback((src: Obj[], d: number) => {
    const ids = new Map(src.map(o => [o.id, newId()]))
    insert(src.map((o, i) => ({ ...o, id: ids.get(o.id)!, x: o.x + d, y: o.y + d, z: o.type === 'frame' ? o.z : Date.now() / 1000 + i / 1000, from: o.from && (ids.get(o.from) ?? o.from), to: o.to && (ids.get(o.to) ?? o.to) })))
  }, [insert])

  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input,textarea,select,[contenteditable]')) return
      const mod = e.metaKey || e.ctrlKey, k = e.key.toLowerCase(), picked = [...s.selection.v].flatMap(i => s.objs.get(i) ?? [])
      const done = () => e.preventDefault()
      if (mod) {
        if (k === 'z') { done(); if (e.shiftKey) s.redo(); else s.undo() }
        else if (k === 'y') { done(); s.redo() }
        else if (k === 'a') { done(); s.selection.set(new Set(s.objs.keys())) }
        else if (k === 'c' || k === 'x') { if (picked.length) { localStorage.setItem('clip', JSON.stringify(picked)); if (k === 'x') s.remove(s.selection.v) } }
        else if (k === 'v') { try { const c = JSON.parse(localStorage.getItem('clip') ?? '[]'); if (c.length) clone(c, 30) } catch {} }
        else if (k === 'd') { done(); if (picked.length) clone(picked, 30) }
        else if (k === '=' || k === '+') { done(); view.zoom(view.v.z * 1.25) } else if (k === '-') { done(); view.zoom(view.v.z / 1.25) } else if (k === '0') { done(); view.zoom(1) }
        return
      }
      if (e.key === 'Escape') { setTool('select'); s.selection.set(new Set()); setMenu(null) }
      else if (e.key === 'Delete' || e.key === 'Backspace') { if (picked.length) { done(); s.remove(s.selection.v) } }
      else if (e.key === 'Enter' && picked.length === 1 && s.canEdit) { done(); s.editing.set(picked[0]!.id) }
      else if (e.key.startsWith('Arrow') && picked.length) {
        done(); const n = e.shiftKey ? 20 : 2, dx = e.key === 'ArrowLeft' ? -n : e.key === 'ArrowRight' ? n : 0, dy = e.key === 'ArrowUp' ? -n : e.key === 'ArrowDown' ? n : 0
        if (!e.repeat) s.step()
        s.patch(picked.map(o => [o.id, { x: o.x + dx, y: o.y + dy }]))
      } else if (k === '1' && e.shiftKey || e.key === '!') fitAll()
      else { const t = TOOLS.find(t => t[2].toLowerCase() === k); if (t && !e.altKey && (s.canEdit || t[0] === 'hand' || t[0] === 'select')) setTool(t[0]) }
    }
    addEventListener('keydown', down)
    return () => removeEventListener('keydown', down)
  }, [s, view, clone, fitAll])

  const runAi = useCallback(async (body: object) => { setPanel('ai'); const r = await guard(api('POST', `/boards/${id}/ai`, body)); if (r) setJobs(l => l.some(j => j.id === r.job.id) ? l : [r.job, ...l]); return !!r }, [id, guard])
  const unread = notifs.filter(n => !n.read).length

  if (status === 'denied') return <Gone text="This board was deleted, or you no longer have access" />
  return <div className="board" data-loaded={loaded} data-status={status} data-role={role} data-count={lists.frames.length + lists.connectors.length + lists.items.length}>
    <Canvas s={s} view={view} tool={tool} setTool={setTool} comments={comments} openThread={openThread} />

    <header className="bar left">
      <button aria-label="All boards" onClick={() => go('/')}><ChevronLeft size={18} /></button>
      <input aria-label="Board title" className="title" value={title} disabled={!canEdit} maxLength={120} size={Math.max(8, Math.min(32, title.length))} onChange={e => setTitle(e.target.value)}
        onKeyDown={e => e.key === 'Enter' && e.currentTarget.blur()} onBlur={() => { if (canEdit && title.trim()) void guard(api('PATCH', `/boards/${id}`, { title })) }} />
      <SaveState status={status} role={role} />
    </header>

    <div className="bar right">
      <Avatars s={s} view={view} />
      <button aria-label="Notifications" aria-expanded={menu === 'bell'} onClick={() => { setMenu(menu === 'bell' ? null : 'bell'); if (unread) void api('POST', '/notifications/read').then(loadNotifs, () => {}) }}><Bell size={18} />{unread > 0 && <b className="badge" data-testid="unread">{unread}</b>}</button>
      <button aria-label="Comments" aria-pressed={panel === 'comments'} onClick={() => { setThread(null); setPanel(panel === 'comments' ? null : 'comments') }}><MessageSquare size={18} /></button>
      <button aria-label="Version history" aria-pressed={panel === 'history'} onClick={() => setPanel(panel === 'history' ? null : 'history')}><History size={18} /></button>
      <button aria-label="Export" aria-expanded={menu === 'export'} onClick={() => setMenu(menu === 'export' ? null : 'export')}><Download size={18} /></button>
      {role === 'owner' && <button className="primary" onClick={() => setShare(true)}><Share2 size={16} />Share</button>}
      {menu === 'export' && <div className="menu">{(['png', 'svg', 'pdf'] as const).map(f => <button key={f} onClick={() => { setMenu(null); if (!s.objs.size) return say('There is nothing on the board to export'); void guard(import('./export.ts').then(m => m.download([...s.objs.values()], title, f))) }}>{f.toUpperCase()}</button>)}</div>}
      {menu === 'bell' && <div className="menu wide">{notifs.length ? notifs.map(n => <button key={n.id} className={n.read ? '' : 'new'} onClick={() => {
        setMenu(null)
        if (n.board_id !== id) return go(`/board/${n.board_id}`)
        setThread(n.object_id); setPanel('comments'); if (n.object_id) show(n.object_id)
      }}><strong>{n.author_name} {n.kind === 'mention' ? 'mentioned you' : 'replied'}</strong><span>{n.body}</span><small>{n.title}</small></button>) : <p>No notifications yet. You get one when someone mentions you or replies.</p>}</div>}
    </div>

    <nav className="bar tools" aria-label="Tools">
      {TOOLS.filter(t => canEdit || t[0] === 'select' || t[0] === 'hand').map(([t, label, key, Icon]) => <button key={t} aria-label={label} title={`${label} (${key})`} aria-pressed={tool === t} onClick={() => setTool(t)}><Icon size={19} /></button>)}
      {canEdit && <>
        <i />
        <button aria-label="Templates" title="Templates" aria-expanded={menu === 'tpl'} onClick={() => setMenu(menu === 'tpl' ? null : 'tpl')}><LayoutTemplate size={19} /></button>
        <Voice s={s} view={view} insert={insert} say={say} />
        <button className="ai" aria-label="AI facilitator" title="AI facilitator" aria-pressed={panel === 'ai'} onClick={() => setPanel(panel === 'ai' ? null : 'ai')}><Sparkles size={18} />AI</button>
        <i />
        <button aria-label="Undo" title="Undo" disabled={undo[0] === '0'} onClick={() => s.undo()}><Undo2 size={19} /></button>
        <button aria-label="Redo" title="Redo" disabled={undo[1] === '0'} onClick={() => s.redo()}><Redo2 size={19} /></button>
      </>}
      {menu === 'tpl' && <div className="menu up">{Object.entries(TEMPLATES).map(([k, t]) => <button key={k} onClick={() => { setMenu(null); addTemplate(k as TemplateId) }}>{t.name}</button>)}</div>}
    </nav>

    <Zoom view={view} fit={fitAll} />
    {canComment && sel.size > 0 && <SelectionBar s={s} view={view} canEdit={canEdit} clone={clone} comment={openThread} cluster={ids => void runAi({ kind: 'cluster', ids })} ai={meta.ai} />}

    {loaded && !s.objs.size && canEdit && <div className="empty"><h2>Start with a note</h2><p>Double-click anywhere, or press N. You can also open a template or ask the AI to draw something.</p></div>}

    {panel === 'comments' && <CommentsPanel s={s} comments={comments} objectId={thread} setObject={setThread} canComment={canComment} close={() => setPanel(null)} guard={guard} show={show} owner={role === 'owner'} reload={loadComments} />}
    {panel === 'history' && <HistoryPanel id={id} canEdit={canEdit} tick={tick} guard={guard} say={say} close={() => setPanel(null)} />}
    {panel === 'ai' && canEdit && <AiPanel s={s} jobs={jobs} enabled={meta.ai} run={runAi} center={() => view.center()} show={ids => view.fit(bounds(ids.flatMap(i => s.objs.get(i) ?? [])))} close={() => setPanel(null)} />}
    {share && <ShareDialog id={id} me={s.me.id} tick={tick} close={() => setShare(false)} guard={guard} say={say} />}
    {toast && <Toast key={toast.ai ?? toast.text} s={s} toast={toast} canEdit={canEdit} />}
  </div>
}

function Toast({ s, toast, canEdit }: { s: BoardStore; toast: { text: string; ai?: string }; canEdit: boolean }) {
  useCell(s.aiTick)
  const undone = toast.ai && aiStateOf(s.doc).get(toast.ai)?.undone
  return <div className="toast" role="status">{toast.text}{toast.ai && canEdit && <button onClick={() => s.toggleAi(toast.ai!, !undone)}>{undone ? 'Redo' : 'Undo'}</button>}</div>
}

function SaveState({ status, role }: { status: string; role: string }) {
  if (role === 'viewer' || role === 'commenter') return <span className="save">{status === 'offline' ? <><CloudOff size={15} />Offline</> : role === 'viewer' ? 'View only' : 'Can comment'}</span>
  return <span className="save" data-testid="save-state">{status === 'offline' ? <><CloudOff size={15} />Offline, edits kept on this device</> : status === 'saved' ? <><Check size={15} />Saved</> : status === 'saving' ? 'Saving' : 'Connecting'}</span>
}

function Avatars({ s, view }: { s: BoardStore; view: View }) {
  const peers = useCell(s.peers), people = [...new Map(peers.map(p => [p.user.id, p])).values()].filter(p => p.user.id !== s.me.id)
  return <div className="avatars" data-testid="avatars">{people.slice(0, 5).map(p => <button key={p.user.id} title={`Go to ${p.user.name}`} aria-label={`Go to ${p.user.name}`} style={{ background: p.user.color }} onClick={() => { if (p.cursor) view.fit({ x: p.cursor.x - 400, y: p.cursor.y - 250, w: 800, h: 500 }) }}>{p.user.name.slice(0, 1).toUpperCase()}</button>)}{people.length > 5 && <span>+{people.length - 5}</span>}</div>
}

function Zoom({ view, fit }: { view: View; fit: () => void }) {
  const v = useCell(view)
  return <div className="bar zoom"><button aria-label="Zoom out" onClick={() => view.zoom(v.z / 1.25)}><Minus size={17} /></button><button className="pct" aria-label="Reset zoom" onClick={() => view.zoom(1)}>{Math.round(v.z * 100)}%</button><button aria-label="Zoom in" onClick={() => view.zoom(v.z * 1.25)}><Plus size={17} /></button><button aria-label="Fit board to screen" onClick={fit}><Maximize size={16} /></button></div>
}

function SelectionBar({ s, view, canEdit, clone, comment, cluster, ai }: { s: BoardStore; view: View; canEdit: boolean; clone: (o: Obj[], d: number) => void; comment: (id: string) => void; cluster: (ids: string[]) => void; ai: boolean }) {
  const sel = useCell(s.selection), v = useCell(view), editing = useCell(s.editing)
  useCell(s.moved)
  const list = [...sel].flatMap(i => s.objs.get(i) ?? []), b = bounds(list.filter(o => o.type !== 'connector'))
  if (!list.length || (editing && list.length === 1 && list[0]!.type === 'connector')) return null
  const size = view.size(), x = b ? (b.x + b.w / 2) * v.z + v.x : size.w / 2, y = b ? b.y * v.z + v.y - 62 : 80
  const set = (f: (o: Obj) => Fields) => { s.step(); s.patch(list.map(o => [o.id, f(o)])); s.step() }
  const zs = () => [...s.objs.values()].filter(o => o.type !== 'frame').map(o => o.z), stickies = list.filter(o => o.type === 'sticky' && o.text.trim())
  return <div className="bar selection" style={{ left: Math.min(size.w - 230, Math.max(230, x)), top: Math.min(size.h - 140, Math.max(72, y)) }}>
    {canEdit && <>
      {list.some(o => o.type !== 'text' && o.type !== 'connector') && Object.entries(PALETTE).map(([k, [fill, edge]]) => <button key={k} className="swatch" aria-label={`Colour ${k}`} title={k} style={{ background: fill, borderColor: edge }} onClick={() => set(() => ({ color: k }))} />)}
      <i />
      {ai && stickies.length > 1 && <button className="ai" onClick={() => cluster(stickies.map(o => o.id))}><Boxes size={17} />Cluster</button>}
      <button aria-label="Bring to front" title="Bring to front" onClick={() => { const m = Math.max(...zs()); set(o => o.type === 'frame' ? {} : { z: m + 1 }) }}><BringToFront size={17} /></button>
      <button aria-label="Send to back" title="Send to back" onClick={() => { const m = Math.min(...zs()); set(o => o.type === 'frame' ? {} : { z: m - 1 }) }}><SendToBack size={17} /></button>
      <button aria-label="Duplicate" title="Duplicate" onClick={() => clone(list, 30)}><Copy size={17} /></button>
    </>}
    {list.length === 1 && <button aria-label="Comment" title="Comment" onClick={() => comment(list[0]!.id)}><MessageSquare size={17} /></button>}
    {canEdit && <button aria-label="Delete" title="Delete" onClick={() => s.remove(sel)}><Trash2 size={17} /></button>}
  </div>
}

/** Speak, and each finished sentence becomes a sticky. Uses the browser's own speech recognition. */
function Voice({ view, insert, say }: { s: BoardStore; view: View; insert: (o: { id: string; type: 'sticky'; x: number; y: number; text: string; color: string }[]) => void; say: (t: string) => void }) {
  const [on, setOn] = useState(false), rec = useRef<any>(null), n = useRef(0)
  useEffect(() => () => rec.current?.abort(), [])
  const toggle = () => {
    if (on) { rec.current?.stop(); rec.current = null; return setOn(false) }
    const R = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition
    if (!R) return say('This browser has no speech recognition. Chrome, Edge and Safari do.')
    const r = rec.current = new R()
    r.continuous = true; r.interimResults = false; r.lang = navigator.language
    r.onresult = (e: any) => {
      for (let i = e.resultIndex; i < e.results.length; i++) if (e.results[i].isFinal) {
        const text = e.results[i][0].transcript.trim(), c = view.center(), k = n.current++
        if (text) insert([{ id: newId(), type: 'sticky', color: 'yellow', text: text[0].toUpperCase() + text.slice(1), x: Math.round(c.x - 390 + (k % 4) * 200), y: Math.round(c.y - 190 + (Math.floor(k / 4) % 3) * 200) }])
      }
    }
    r.onerror = (e: any) => { if (e.error === 'no-speech') return; rec.current = null; setOn(false); say(e.error === 'not-allowed' ? 'Allow the microphone to add notes by voice' : `Voice input stopped (${e.error})`) }
    r.onend = () => { if (rec.current === r) try { r.start() } catch { setOn(false) } } // browsers stop after a silence
    r.start(); setOn(true); say('Listening. Each sentence becomes a sticky note.')
  }
  return <button aria-label="Add notes by voice" title="Add notes by voice" aria-pressed={on} className={on ? 'rec' : ''} onClick={toggle}><Mic size={19} /></button>
}
