import type { Role } from './store.ts'
// A token from ?token= stays in this tab, so several roles can be open side by side in one browser.
const url = new URL(location.href), fromUrl = url.searchParams.get('token')
if (fromUrl) {
  sessionStorage.setItem('token', fromUrl)
  url.searchParams.delete('token')
  history.replaceState(null, '', url)
}
export const token = () => sessionStorage.getItem('token') ?? localStorage.getItem('token')
export function setToken(t: string | null) {
  sessionStorage.removeItem('token')
  if (t) localStorage.setItem('token', t); else localStorage.removeItem('token')
}
export class ApiError extends Error { status: number; constructor(status: number, m: string) { super(m); this.status = status } }
export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  let r: Response
  try {
    r = await fetch(`/api${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token() ? { authorization: `Bearer ${token()}` } : {}) },
    })
  } catch { throw new ApiError(0, 'You are offline. This will work again once you reconnect.') }
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new ApiError(r.status, j.error ?? `Request failed (${r.status})`)
  return j
}
export type Me = { id: string; name: string; email: string | null }
export type Meta = { board: { id: string; title: string; workspace_id: string }; role: Role; user: Me; ai: boolean }
export type Comment = { id: string; object_id: string | null; parent_id: string | null; author_id: string | null; author_name: string; body: string; resolved: boolean; created_at: string }
export type Job = { id: string; kind: string; status: 'queued' | 'running' | 'done' | 'failed'; stage: string; progress: number; result: any; error: string | null; user_id: string; user_name: string; created_at: string }
export type Notif = { id: number; kind: string; read: boolean; created_at: string; board_id: string; title: string; comment_id: string; object_id: string | null; author_name: string; body: string }
