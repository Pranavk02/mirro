import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { LoaderCircle, Plus, Trash2, Users } from 'lucide-react'
import '@fontsource-variable/schibsted-grotesk'
import './styles.css'
import { TEMPLATES } from '../../shared/templates.ts'
import { api, ApiError, setToken, token, type Me } from './api.ts'
import { BoardPage } from './board.tsx'
import type { Role } from './store.ts'

export const go = (path: string) => { history.pushState(null, '', path); dispatchEvent(new PopStateEvent('popstate')) }

function App() {
  const [, render] = useState(0), path = location.pathname
  // Count navigations instead of storing the path: signing in at "/" goes to "/" and must still re-render.
  useEffect(() => { const f = () => render(n => n + 1); addEventListener('popstate', f); return () => removeEventListener('popstate', f) }, [])
  const board = /^\/(?:boards?|b)\/([\w-]+)/.exec(path)?.[1], share = /^\/s\/([\w-]+)/.exec(path)?.[1]
  if (board) return <BoardPage key={board} id={board} />
  if (share) return <Join link={share} />
  return token() && path !== '/login' ? <Home /> : <Auth />
}

const Mark = () => <span className="mark"><img src="/icon.svg" alt="" width={28} height={28} />Mirro</span>
function useForm(fn: (f: Record<string, string>) => Promise<unknown>) {
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  return { error, busy, submit: (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); setBusy(true); setError(''); fn(Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>).catch((x: Error) => setError(x.message)).finally(() => setBusy(false)) } }
}

function Auth() {
  const [isNew, setNew] = useState(false)
  const f = useForm(async v => { setToken((await api('POST', `/auth/${isNew ? 'signup' : 'login'}`, v)).token); const next = new URLSearchParams(location.search).get('next'); go(next?.startsWith('/') && !next.startsWith('//') ? next : '/') })
  return <main className="auth"><section><Mark /><h1>{isNew ? 'Create your account' : 'Sign in'}</h1>
    <form onSubmit={f.submit} key={String(isNew)}>
      {isNew && <label>Name<input name="name" required maxLength={60} autoComplete="name" /></label>}
      <label>Email<input name="email" type="email" required autoComplete="email" /></label>
      <label>Password<input name="password" type="password" required minLength={isNew ? 8 : 1} autoComplete={isNew ? 'new-password' : 'current-password'} />{isNew && <small>At least 8 characters</small>}</label>
      {f.error && <p className="warn" role="alert">{f.error}</p>}
      <button className="primary" disabled={f.busy}>{isNew ? 'Create account' : 'Sign in'}</button>
    </form>
    <p>{isNew ? 'Already have an account?' : 'New to Mirro?'} <button className="link" onClick={() => setNew(!isNew)}>{isNew ? 'Sign in' : 'Create an account'}</button></p></section>
    <Scene /></main>
}
/** The product in one picture: three people editing the same notes. */
const Scene = () => <div className="scene" aria-hidden="true">
  {[['Search is slow on mobile', 8, 14, '#ffe066'], ['Cache results per user?', 34, 30, '#ffe066'], ['Ship the new onboarding', 58, 12, '#a5d8ff'], ['Interview five customers', 14, 56, '#b2f2bb'], ['Who owns the rollout?', 50, 58, '#ffa8c5']].map(([t, x, y, c]) => <div key={t} className="note" style={{ left: `${x}%`, top: `${y}%`, background: c as string }}>{t}</div>)}
  {[['Asha', 30, 26, '#d6336c'], ['Tom', 74, 38, '#1971c2'], ['Mei', 42, 78, '#2b8a3e']].map(([n, x, y, c]) => <div key={n} className="tag" style={{ left: `${x}%`, top: `${y}%`, background: c as string }}>{n}</div>)}
</div>

function Join({ link }: { link: string }) {
  const [info, setInfo] = useState<{ title: string; role: Role } | null>(null), [error, setError] = useState('')
  const enter = useCallback(async (name?: string) => { const r = await api('POST', `/share/${link}/join`, { name }); if (r.token) setToken(r.token); go(`/board/${r.board_id}`) }, [link])
  const f = useForm(v => enter(v.name))
  useEffect(() => {
    api('GET', `/share/${link}`).then(async i => {
      if (token()) try { await api('GET', '/me'); return await enter() } catch (e) { if ((e as ApiError).status !== 401) throw e; setToken(null) }
      setInfo(i)
    }).catch((e: Error) => setError(e.message))
  }, [link, enter])
  if (error) return <div className="center"><h1>{error}</h1><button className="primary" onClick={() => go('/')}>Go to Mirro</button></div>
  if (!info) return <div className="center"><LoaderCircle className="spin" /></div>
  return <main className="auth"><section><Mark /><h1>{info.title}</h1><p>You are invited as {info.role === 'editor' ? 'an editor' : `a ${info.role}`}.</p>
    <form onSubmit={f.submit}><label>Your name<input name="name" required maxLength={60} autoComplete="name" autoFocus /></label>{f.error && <p className="warn" role="alert">{f.error}</p>}<button className="primary" disabled={f.busy}>Join as guest</button></form>
    <p><button className="link" onClick={() => go(`/login?next=/s/${link}`)}>Sign in instead</button></p></section><Scene /></main>
}

type WS = { id: string; name: string; role: Role }
type B = { id: string; title: string; updated_at: string; workspace_id: string; ws_role: Role | null; board_role: Role | null }
function Home() {
  const [data, setData] = useState<{ workspaces: WS[]; boards: B[] } | null>(null), [me, setMe] = useState<Me | null>(null), [error, setError] = useState(''), [people, setPeople] = useState<WS | null>(null)
  const load = useCallback(() => Promise.all([api('GET', '/home').then(setData), api('GET', '/me').then(r => setMe(r.user))]).catch((e: ApiError) => { if (e.status === 401) { setToken(null); go('/login') } else setError(e.message) }), [])
  useEffect(() => { document.title = 'Mirro'; void load() }, [load])
  const run = (p: Promise<unknown>) => p.catch((e: Error) => setError(e.message))
  const create = (workspace_id: string, template?: string) => run(api('POST', '/boards', { workspace_id, title: template ? TEMPLATES[template as 'retro'].name : 'Untitled board', template }).then(r => go(`/board/${r.id}`)))
  const known = new Set(data?.workspaces.map(w => w.id)), shared = data?.boards.filter(b => !known.has(b.workspace_id)) ?? []
  const card = (b: B) => <li key={b.id}><a href={`/board/${b.id}`} onClick={e => { if (!e.metaKey && !e.ctrlKey) { e.preventDefault(); go(`/board/${b.id}`) } }}><strong>{b.title}</strong><small>Edited {new Date(b.updated_at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}</small></a>
    {(b.ws_role === 'owner' || b.board_role === 'owner') && <button aria-label={`Delete ${b.title}`} onClick={() => { if (confirm(`Delete “${b.title}” for everyone? This cannot be undone.`)) void run(api('DELETE', `/boards/${b.id}`).then(load)) }}><Trash2 size={16} /></button>}</li>
  return <main className="home">
    <header><Mark /><span>{me?.name}<button className="link" onClick={() => { void api('POST', '/auth/logout').catch(() => {}).finally(() => { setToken(null); go('/login') }) }}>Sign out</button></span></header>
    {error && <p className="warn" role="alert">{error}</p>}
    {!data ? !error && <LoaderCircle className="spin" /> : <>
      {data.workspaces.map(w => <section key={w.id}>
        <div className="ws"><h1>{w.name}</h1>{w.role === 'owner' && <button onClick={() => setPeople(w)}><Users size={16} />Members</button>}</div>
        {(w.role === 'owner' || w.role === 'editor') && <div className="new"><button className="primary" onClick={() => create(w.id)}><Plus size={17} />New board</button>{Object.entries(TEMPLATES).map(([k, t]) => <button key={k} onClick={() => create(w.id, k)}>{t.name}</button>)}</div>}
        <ul className="cards">{data.boards.filter(b => b.workspace_id === w.id).map(card)}</ul>
        {!data.boards.some(b => b.workspace_id === w.id) && <p className="hint">No boards here yet.</p>}
      </section>)}
      {shared.length > 0 && <section><div className="ws"><h1>Shared with you</h1></div><ul className="cards">{shared.map(card)}</ul></section>}
      <form className="row add-ws" onSubmit={e => { e.preventDefault(); const f = e.currentTarget; void run(api('POST', '/workspaces', { name: new FormData(f).get('name') }).then(() => { f.reset(); return load() })) }}><input name="name" required maxLength={60} placeholder="New workspace name" aria-label="New workspace name" /><button>Create workspace</button></form>
    </>}
    {people && <Members ws={people} close={() => setPeople(null)} />}
  </main>
}
function Members({ ws, close }: { ws: WS; close: () => void }) {
  const [list, setList] = useState<{ id: string; name: string; email: string; role: Role }[]>([])
  const load = useCallback(() => api('GET', `/workspaces/${ws.id}/members`).then(r => setList(r.members)), [ws.id])
  useEffect(() => { void load() }, [load])
  const f = useForm(v => api('POST', `/workspaces/${ws.id}/members`, v).then(load))
  return <dialog ref={d => { if (d && !d.open) d.showModal() }} onClose={close}><div className="dialog"><div className="side-head"><h2>{ws.name}</h2><button onClick={close}>Done</button></div>
    <p className="hint">Members get this role on every board in the workspace.</p>
    <form className="row" onSubmit={f.submit}><input name="email" type="email" required placeholder="Email" aria-label="Email" /><select name="role" aria-label="Role"><option value="editor">can edit</option><option value="commenter">can comment</option><option value="viewer">can view</option></select><button className="primary" disabled={f.busy}>Add</button></form>
    {f.error && <p className="warn" role="alert">{f.error}</p>}
    {list.map(m => <div key={m.id} className="row person"><span>{m.name}<small>{m.email}</small></span><span>{m.role}</span>{m.role !== 'owner' && <button aria-label={`Remove ${m.name}`} onClick={() => void api('DELETE', `/workspaces/${ws.id}/members/${m.id}`).then(load)}><Trash2 size={15} /></button>}</div>)}
  </div></dialog>
}

if ('serviceWorker' in navigator && import.meta.env.PROD) void navigator.serviceWorker.register('/sw.js').then(async () => {
  // The first visit loads before the worker takes over, so hand it the files already on the page.
  const c = await caches.open('mirro-1'), files = performance.getEntriesByType('resource').map(r => r.name).filter(n => n.startsWith(`${location.origin}/assets/`))
  await c.addAll(['/', '/icon.svg', ...new Set(files)])
}).catch(() => {})
createRoot(document.getElementById('root')!).render(<App />)
