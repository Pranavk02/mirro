import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Boxes, Check, Copy, FileText, MessageSquareWarning, RotateCcw, Trash2, Workflow, X } from 'lucide-react'
import { aiOf, aiStateOf } from '../../shared/board.ts'
import { api, type Comment, type Job } from './api.ts'
import { useCell, type BoardStore, type Role } from './store.ts'

type Guard = <T>(p: Promise<T>) => Promise<T | undefined>
type Member = { id: string; name: string; email: string | null; board_role: Role | null; ws_role: Role | null }
const when = (t: string) => { const m = (Date.now() - +new Date(t)) / 60_000; return m < 1 ? 'just now' : m < 60 ? `${Math.floor(m)} min ago` : new Date(t).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) }

function Side({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  return <aside className="side" aria-label={title}><div className="side-head"><h2>{title}</h2><button aria-label="Close" onClick={close}><X size={18} /></button></div><div className="side-body">{children}</div></aside>
}

/** Comment box with @ suggestions. */
function Composer({ id, placeholder, send }: { id: string; placeholder: string; send: (t: string) => Promise<unknown> }) {
  const [v, setV] = useState(''), [people, setPeople] = useState<Member[]>([]), [busy, setBusy] = useState(false), ref = useRef<HTMLTextAreaElement>(null)
  const q = /(?:^|\s)@([^@\n]{0,30})$/.exec(v)?.[1]
  useEffect(() => { if (q !== undefined && !people.length) api('GET', `/boards/${id}/members`).then(r => setPeople(r.members), () => {}) }, [q !== undefined, id])
  const match = q === undefined ? [] : people.filter(p => p.name.toLowerCase().startsWith(q.toLowerCase()) && p.name.toLowerCase() !== q.trim().toLowerCase()).slice(0, 5)
  const pick = (m: Member) => { setV(v.slice(0, v.length - q!.length) + m.name + ' '); ref.current?.focus() }
  const submit = async () => { if (!v.trim() || busy) return; setBusy(true); if (await send(v)) setV(''); setBusy(false) }
  return <form className="composer" onSubmit={e => { e.preventDefault(); void submit() }}>
    {match.length > 0 && <div className="suggest">{match.map(m => <button type="button" key={m.id} onClick={() => pick(m)}>{m.name}</button>)}</div>}
    <textarea ref={ref} rows={2} value={v} placeholder={placeholder} aria-label={placeholder} maxLength={4000} onChange={e => setV(e.target.value)}
      onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (match.length) pick(match[0]!); else void submit() } }} />
    <button className="primary" disabled={!v.trim() || busy}>Send</button>
  </form>
}

export function CommentsPanel({ s, comments, objectId, setObject, canComment, close, guard, show, owner, reload }: {
  s: BoardStore; comments: Comment[]; objectId: string | null; setObject: (o: string | null) => void; canComment: boolean; close: () => void; guard: Guard; show: (o: string) => void; owner: boolean; reload: () => Promise<void>
}) {
  const [done, setDone] = useState(false)
  useCell(s.moved)
  const post = (body: string, parent_id?: string) => guard(api('POST', `/boards/${s.id}/comments`, { body, parent_id, object_id: objectId }).then(async r => { await reload(); return r }))
  const act = (p: Promise<unknown>) => void guard(p.then(reload))
  const threads = comments.filter(c => !c.parent_id && c.resolved === done && (!objectId || c.object_id === objectId)).reverse()
  const label = (id: string) => { const o = s.objs.get(id); return o ? o.text.trim().slice(0, 40) || `Untitled ${o.type}` : 'Deleted object' }
  return <Side title="Comments" close={close}>
    <div className="tabs"><button aria-pressed={!done} onClick={() => setDone(false)}>Open</button><button aria-pressed={done} onClick={() => setDone(true)}>Resolved</button></div>
    {objectId && <p className="scope">On “{label(objectId)}” <button className="link" onClick={() => setObject(null)}>Show all</button></p>}
    {canComment && !done && <Composer id={s.id} placeholder={objectId ? 'Comment on this object. Type @ to mention.' : 'Comment on the board. Type @ to mention.'} send={t => post(t)} />}
    {!threads.length && <p className="hint">{done ? 'Nothing resolved yet.' : 'No open comments.'}</p>}
    {threads.map(c => <article key={c.id} className="thread">
      {c.object_id && !objectId && <button className="link" onClick={() => show(c.object_id!)}>{label(c.object_id)}</button>}
      {[c, ...comments.filter(r => r.parent_id === c.id)].map(m => <div key={m.id} className="msg">
        <strong>{m.author_name}</strong> <small>{when(m.created_at)}</small>
        {canComment && (m.author_id === s.me.id || owner) && <button className="x" aria-label="Delete comment" onClick={() => act(api('DELETE', `/boards/${s.id}/comments/${m.id}`))}><Trash2 size={13} /></button>}
        <p>{m.body}</p>
      </div>)}
      {canComment && <><button className="link" onClick={() => act(api('PATCH', `/boards/${s.id}/comments/${c.id}`, { resolved: !done }))}>{done ? 'Reopen' : 'Resolve'}</button>{!done && <Composer id={s.id} placeholder="Reply" send={t => post(t, c.id)} />}</>}
    </article>)}
  </Side>
}

type Version = { id: number; name: string | null; by_name: string | null; objects: number; created_at: string }
export function HistoryPanel({ id, canEdit, tick, guard, say, close }: { id: string; canEdit: boolean; tick: number; guard: Guard; say: (t: string) => void; close: () => void }) {
  const [list, setList] = useState<Version[] | null>(null), [name, setName] = useState(''), [busy, setBusy] = useState(false)
  const load = useCallback(() => guard(api('GET', `/boards/${id}/versions`).then(r => setList(r.versions))), [id, guard])
  useEffect(() => { void load() }, [load, tick])
  const restore = async (v: Version) => { setBusy(true); if (await guard(api('POST', `/boards/${id}/versions/${v.id}/restore`))) say('Version restored for everyone. The board as it was is saved in history.'); await load(); setBusy(false) }
  return <Side title="Version history" close={close}>
    {canEdit && <form className="row" onSubmit={async e => { e.preventDefault(); if (await guard(api('POST', `/boards/${id}/versions`, { name }))) { setName(''); void load() } }}>
      <input value={name} onChange={e => setName(e.target.value)} placeholder="Name this version" aria-label="Version name" maxLength={80} /><button className="primary" disabled={!name.trim()}>Save</button></form>}
    <p className="hint">A version is also saved every 10 minutes while people edit.</p>
    {list?.length === 0 && <p className="hint">No versions yet.</p>}
    {list?.map(v => <div key={v.id} className="version"><div><strong>{v.name ?? 'Automatic version'}</strong><small>{when(v.created_at)}{v.by_name ? `, ${v.by_name}` : ''} · {v.objects} objects</small></div>
      {canEdit && <button disabled={busy} onClick={() => void restore(v)}><RotateCcw size={15} />Restore</button>}</div>)}
  </Side>
}

export function AiPanel({ s, jobs, enabled, run, center, show, close }: { s: BoardStore; jobs: Job[]; enabled: boolean; run: (b: object) => Promise<boolean>; center: () => { x: number; y: number }; show: (ids: string[]) => void; close: () => void }) {
  const [prompt, setPrompt] = useState(''), sel = useCell(s.selection)
  useCell(s.aiTick); useCell(s.moved)
  const notes = [...sel].filter(i => s.objs.get(i)?.type === 'sticky' && s.objs.get(i)!.text.trim()), all = [...s.objs.values()].filter(o => o.type === 'sticky' && o.text.trim()).length
  const n = notes.length > 1 ? notes.length : all
  return <Side title="AI facilitator" close={close}>
    {!enabled && <p className="warn">AI is not set up on this server. Add an ANTHROPIC_API_KEY to turn it on.</p>}
    <form onSubmit={async e => { e.preventDefault(); if (await run({ kind: 'diagram', prompt, at: center() })) setPrompt('') }}>
      <label htmlFor="ai-prompt">Draw a diagram</label>
      <textarea id="ai-prompt" rows={3} value={prompt} maxLength={4000} onChange={e => setPrompt(e.target.value)} placeholder="Draw the architecture of a URL shortener" />
      <button className="primary" disabled={!enabled || prompt.trim().length < 3}><Workflow size={16} />Draw it</button>
    </form>
    <div className="ai-actions">
      <button disabled={!enabled || n < 2} onClick={() => void run({ kind: 'cluster', ids: notes.length > 1 ? notes : [] })}><Boxes size={17} /><span>Cluster notes<small>{n < 2 ? 'Needs two notes with text' : notes.length > 1 ? `${n} selected` : `All ${n} on the board`}</small></span></button>
      <button disabled={!enabled || !s.objs.size} onClick={() => void run({ kind: 'summary' })}><FileText size={17} /><span>Summarise board<small>With action items</small></span></button>
      <button disabled={!enabled || !s.objs.size} onClick={() => void run({ kind: 'critique' })}><MessageSquareWarning size={17} /><span>Critique my design<small>Leaves comments on objects</small></span></button>
    </div>
    <h3>Activity</h3>
    {!jobs.length && <p className="hint">Runs show up here for everyone on the board.</p>}
    {jobs.map(j => {
      const edit = aiOf(s.doc).get(j.id), undone = aiStateOf(s.doc).get(j.id)?.undone
      return <div key={j.id} className="job" data-testid="job" data-kind={j.kind} data-status={j.status}>
        <strong>{{ cluster: 'Cluster notes', diagram: 'Diagram', summary: 'Board summary', critique: 'Design critique' }[j.kind]}</strong><small>{j.user_name}, {when(j.created_at)}</small>
        {(j.status === 'queued' || j.status === 'running') && <progress max={100} value={j.progress} aria-label="Progress" />}
        <p className={j.status === 'failed' ? 'warn' : ''}>{undone ? 'Undone' : j.error ?? j.stage}</p>
        {edit && <div className="row">{!undone && j.result?.focus && <button onClick={() => show(j.result.focus)}>Show</button>}<button onClick={() => s.toggleAi(j.id, !undone)}>{undone ? 'Redo for everyone' : 'Undo for everyone'}</button></div>}
      </div>
    })}
  </Side>
}

export function ShareDialog({ id, me, tick, close, guard, say }: { id: string; me: string; tick: number; close: () => void; guard: Guard; say: (t: string) => void }) {
  const ref = useRef<HTMLDialogElement>(null), [links, setLinks] = useState<{ token: string; role: Role }[]>([]), [people, setPeople] = useState<Member[]>([])
  const [mail, setMail] = useState(''), [role, setRole] = useState('editor')
  const load = useCallback(() => guard(Promise.all([api('GET', `/boards/${id}/links`).then(r => setLinks(r.links)), api('GET', `/boards/${id}/members`).then(r => setPeople(r.members))])), [id, guard])
  useEffect(() => { void load() }, [load, tick])
  useEffect(() => { ref.current?.showModal() }, [])
  const act = async (p: Promise<unknown>) => { await guard(p); await load() }
  const link = (t: string) => `${location.origin}/s/${t}`
  const word: Record<string, string> = { editor: 'can edit', commenter: 'can comment', viewer: 'can view' }
  const copy = (t: string) => navigator.clipboard?.writeText(link(t)).then(() => say('Link copied'), () => say(link(t))) ?? say(link(t))
  return <dialog ref={ref} onClose={close} onClick={e => { if (e.target === ref.current) close() }}><div className="dialog">
    <div className="side-head"><h2>Share this board</h2><button aria-label="Close" onClick={close}><X size={18} /></button></div>
    <form className="row" onSubmit={async e => { e.preventDefault(); await act(api('PUT', `/boards/${id}/members`, { email: mail, role }).then(() => { setMail('') })) }}>
      <input type="email" required value={mail} onChange={e => setMail(e.target.value)} placeholder="Email of someone with an account" aria-label="Email" />
      <select value={role} onChange={e => setRole(e.target.value)} aria-label="Role">{Object.entries(word).map(([r, t]) => <option key={r} value={r}>{t}</option>)}</select><button className="primary">Add</button></form>
    <h3>Links</h3>
    <p className="hint">Anyone with a link can join, with or without an account.</p>
    {links.map(l => <div key={l.token} className="row"><input readOnly value={link(l.token)} aria-label={`Link: ${word[l.role]}`} onFocus={e => e.target.select()} /><span>{word[l.role]}</span><button aria-label="Copy link" onClick={() => copy(l.token)}><Copy size={16} /></button><button aria-label="Turn off link" onClick={() => void act(api('DELETE', `/boards/${id}/links/${l.token}`))}><Trash2 size={16} /></button></div>)}
    <div className="row">{Object.entries(word).filter(([r]) => !links.some(l => l.role === r)).map(([r, t]) => <button key={r} onClick={() => void act(api('POST', `/boards/${id}/links`, { role: r }))}>New link: {t}</button>)}</div>
    <h3>People</h3>
    {people.map(p => <div key={p.id} className="row person"><span>{p.name}{p.id === me ? ' (you)' : ''}<small>{p.email ?? 'Guest'}</small></span>
      {p.board_role === 'owner' || p.ws_role === 'owner' ? <span><Check size={14} /> owner</span> : p.board_role
        ? <select value={p.board_role} aria-label={`Role of ${p.name}`} onChange={e => void act(api('PUT', `/boards/${id}/members`, { user_id: p.id, role: e.target.value || null }))}>{Object.entries(word).map(([r, t]) => <option key={r} value={r}>{t}</option>)}<option value="">remove</option></select>
        : <span>{word[p.ws_role!]} through the workspace</span>}</div>)}
  </div></dialog>
}
