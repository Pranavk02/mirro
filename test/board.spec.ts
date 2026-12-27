import { readFileSync } from 'node:fs'
import { chromium, expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test'

type Eval = { board_id: string; owner_token: string; editor_token: string; commenter_token: string; viewer_token: string }
const session = async (r: APIRequestContext) => await (await r.post('/api/eval/session')).json() as Eval
const auth = (t: string) => ({ headers: { authorization: `Bearer ${t}` } })
async function open(b: Browser, e: Eval, token: string): Promise<Page> {
  const p = await (await b.newContext()).newPage()
  p.on('pageerror', x => { throw x })
  await p.goto(`/board/${e.board_id}?token=${token}`)
  await expect(p.locator('.board')).toHaveAttribute('data-loaded', 'true')
  return p
}
const add = async (r: APIRequestContext, e: Eval, o: object) => (await (await r.post(`/api/boards/${e.board_id}/objects`, { ...auth(e.editor_token), data: o })).json()).id as string
const objects = async (r: APIRequestContext, e: Eval) => (await (await r.get(`/api/boards/${e.board_id}/objects`, auth(e.owner_token))).json()).objects as any[]
const note = async (p: Page, x: number, y: number, text: string) => { await p.keyboard.press('n'); await p.getByTestId('canvas').click({ position: { x, y } }); await p.locator('.obj textarea').fill(text); await p.keyboard.press('Escape') }

test('six browsers and REST edit at once, nothing is lost', async ({ request }) => {
  const e = await session(request)
  const browsers = await Promise.all(Array.from({ length: 6 }, () => chromium.launch({ executablePath: process.env.PW_CHROMIUM || undefined })))
  try {
    const pages = await Promise.all(browsers.map(async (b, i) => {
      const p = await (await b.newContext({ baseURL: 'http://localhost:3500', viewport: { width: 1100, height: 760 } })).newPage()
      await p.goto(`/board/${e.board_id}?token=${i % 2 ? e.owner_token : e.editor_token}`); await expect(p.locator('.board')).toHaveAttribute('data-loaded', 'true'); return p
    }))
    await Promise.all([
      ...pages.map(async (p, i) => { for (let k = 0; k < 5; k++) await note(p, 150 + k * 150, 130 + i * 85, `b${i}n${k}`) }),
      ...Array.from({ length: 60 }, (_, i) => add(request, e, { type: 'sticky', x: 2000 + i * 200, y: 0, w: 180, h: 180, text: `rest${i}` })),
    ])
    for (const p of pages) {
      await expect(p.locator('.board')).toHaveAttribute('data-count', '90')
      for (let i = 0; i < 6; i++) for (let k = 0; k < 5; k++) await expect(p.getByText(`b${i}n${k}`, { exact: true })).toHaveCount(1)
      await expect(p.getByTestId('peer-cursor').first()).toBeAttached()
    }
    expect(await objects(request, e)).toHaveLength(90)
  } finally { await Promise.all(browsers.map(b => b.close())) }
})

test('two people type in the same note and both texts stay', async ({ browser, request }) => {
  const e = await session(request), id = await add(request, e, { type: 'sticky', x: 0, y: 0, w: 220, h: 220, text: 'middle' })
  const [a, b] = await Promise.all([open(browser, e, e.owner_token), open(browser, e, e.editor_token)])
  for (const p of [a, b]) await p.locator(`[data-id="${id}"]`).dblclick()
  await a.keyboard.press('Home'); await a.keyboard.press('ArrowLeft'); await b.keyboard.press('ArrowRight')
  await Promise.all([a.keyboard.type('start ', { delay: 25 }), b.keyboard.type(' finish', { delay: 25 })])
  await expect.poll(async () => (await objects(request, e))[0].text).toBe('start middle finish')
  await expect(a.locator('.obj textarea')).toHaveValue('start middle finish'); await expect(b.locator('.obj textarea')).toHaveValue('start middle finish')
})

test('offline edits survive a reload and merge on reconnect', async ({ browser, request }) => {
  const e = await session(request), id = await add(request, e, { type: 'sticky', x: 0, y: 0, w: 180, h: 180, text: 'shared' })
  const [a, b] = await Promise.all([open(browser, e, e.owner_token), open(browser, e, e.editor_token)])
  await a.waitForFunction(async () => !!navigator.serviceWorker.controller && !!(await caches.match('/')))
  await a.context().setOffline(true); await expect(a.getByTestId('save-state')).toContainText('Offline')
  await note(a, 250, 200, 'made offline'); await note(b, 1000, 500, 'made online')
  await request.patch(`/api/boards/${e.board_id}/objects/${id}`, { ...auth(e.editor_token), data: { color: 'blue' } })
  await expect(a.getByText('made online')).toHaveCount(0)
  await a.reload(); await expect(a.getByText('made offline')).toBeVisible()
  await a.context().setOffline(false)
  for (const p of [a, b]) for (const t of ['made offline', 'made online', 'shared']) await expect(p.getByText(t, { exact: true })).toHaveCount(1, { timeout: 15_000 })
  await expect(a.getByTestId('save-state')).toContainText('Saved'); expect(await objects(request, e)).toHaveLength(3)
})

test('move, resize, connect, delete; undo is per user', async ({ browser, request }) => {
  const e = await session(request)
  const a1 = await add(request, e, { type: 'rect', x: 0, y: 0, w: 160, h: 100, text: 'A' }), b1 = await add(request, e, { type: 'ellipse', x: 400, y: 0, w: 160, h: 100, text: 'B' })
  const [a, b] = await Promise.all([open(browser, e, e.owner_token), open(browser, e, e.editor_token)])
  const box = async (p: Page, id: string) => (await p.locator(`[data-id="${id}"]`).boundingBox())!, find = async (id: string) => (await objects(request, e)).find(o => o.id === id)
  const drag = async (p: Page, x: number, y: number, X: number, Y: number) => { await p.mouse.move(x, y); await p.mouse.down(); await p.mouse.move((x + X) / 2, (y + Y) / 2, { steps: 4 }); await p.mouse.move(X, Y, { steps: 4 }); await p.mouse.up() }
  let r = await box(a, a1)
  await drag(a, r.x + 50, r.y + 50, r.x + 100, r.y + 180); await expect.poll(async () => { const o = await find(a1); return [o.x, o.y] }).toEqual([50, 130])
  r = await box(a, a1); await drag(a, r.x + r.width, r.y + r.height, r.x + r.width + 60, r.y + r.height + 40); await expect.poll(async () => { const o = await find(a1); return [o.w, o.h] }).toEqual([220, 140])
  await a.keyboard.press('Escape'); await a.keyboard.press('c'); const from = await box(a, a1), to = await box(a, b1)
  await drag(a, from.x + 60, from.y + 60, to.x + 80, to.y + 50)
  await expect.poll(async () => (await objects(request, e)).find(o => o.type === 'connector')).toMatchObject({ from: a1, to: b1 })
  await note(b, 300, 600, 'from b'); await expect(a.getByText('from b')).toBeVisible()
  await a.getByTestId('canvas').focus()
  for (let i = 0; i < 3; i++) await a.keyboard.press('ControlOrMeta+z')
  await expect.poll(async () => { const o = await find(a1); return [o.x, o.y, o.w, o.h] }).toEqual([0, 0, 160, 100])
  await expect(a.getByRole('button', { name: 'Undo', exact: true })).toBeDisabled(); await expect(a.getByText('from b')).toBeVisible()
  for (let i = 0; i < 3; i++) await a.keyboard.press('ControlOrMeta+Shift+z')
  await expect.poll(async () => { const o = await find(a1); return [o.x, o.w] }).toEqual([50, 220])
  await a.locator(`[data-id="${b1}"]`).click(); await a.keyboard.press('Delete')
  await expect.poll(async () => (await objects(request, e)).map(o => o.type).sort()).toEqual(['rect', 'sticky'])
  await a.keyboard.press('ControlOrMeta+z'); await expect.poll(async () => (await objects(request, e)).length).toBe(4)
})

test('AI: diagram, cluster and summary reach everyone and can be undone by anyone', async ({ browser, request }) => {
  const e = await session(request)
  for (const [i, t] of ['speed is bad', 'speed again', 'design nice', 'design ok'].entries()) await add(request, e, { type: 'sticky', x: i * 200, y: 0, w: 180, h: 180, text: t })
  const [a, b] = await Promise.all([open(browser, e, e.editor_token), open(browser, e, e.owner_token)]), count = (p: Page, n: number) => expect(p.locator('.board')).toHaveAttribute('data-count', String(n))
  await a.getByRole('button', { name: 'AI facilitator' }).click()
  await a.getByRole('button', { name: /Cluster notes/ }).click(); await expect(b.getByText('Theme speed')).toBeVisible(); await count(b, 6)
  await a.getByTestId('canvas').focus(); await a.keyboard.press('ControlOrMeta+z'); await count(b, 4) // the person who asked: Ctrl+Z
  expect((await objects(request, e)).map(o => o.x).sort((x, y) => x - y)).toEqual([0, 200, 400, 600])
  await a.keyboard.press('ControlOrMeta+Shift+z'); await count(b, 6)
  await a.getByLabel('Draw a diagram').fill('Draw the architecture of a URL shortener'); await a.getByRole('button', { name: 'Draw it' }).click(); await count(b, 18)
  await b.getByRole('status').getByRole('button', { name: 'Undo' }).click(); await count(a, 6) // someone else: the shared Undo
  await b.getByRole('status').getByRole('button', { name: 'Redo' }).click(); await count(a, 18)
  await a.getByRole('button', { name: /Summarise board/ }).click(); await count(b, 22); await expect(b.getByText('Action items', { exact: true })).toBeAttached()
})

test('comments with a mention notify the other person live; viewers get no tools', async ({ browser, request }) => {
  const e = await session(request), id = await add(request, e, { type: 'sticky', x: 0, y: 0, w: 180, h: 180, text: 'topic' })
  const [c, o, v] = await Promise.all([open(browser, e, e.commenter_token), open(browser, e, e.owner_token), open(browser, e, e.viewer_token)])
  await c.locator(`[data-id="${id}"]`).click(); await c.getByRole('button', { name: 'Comment', exact: true }).click()
  await c.getByLabel(/Comment on this object/).pressSequentially('Agree @Eval ow'); await c.getByRole('button', { name: 'Eval owner', exact: true }).click(); await c.keyboard.press('Enter')
  await expect(o.getByTestId('unread')).toHaveText('1'); await o.getByRole('button', { name: 'Notifications' }).click(); await o.getByText('Eval commenter mentioned you').click()
  await expect(o.locator('.thread')).toContainText('Agree @Eval owner'); await o.getByLabel('Reply').fill('Thanks'); await o.keyboard.press('Enter'); await expect(c.locator('.thread')).toContainText('Thanks')
  await expect(v.getByRole('button', { name: 'Sticky note' })).toHaveCount(0); await v.keyboard.press('n'); await v.getByTestId('canvas').click({ position: { x: 300, y: 300 } }); expect(await objects(request, e)).toHaveLength(1)
})

test('sign up, template, export, share as guest', async ({ browser }) => {
  const p = await (await browser.newContext()).newPage()
  await p.goto('/'); await p.getByRole('button', { name: 'Create an account' }).click()
  await p.getByLabel('Name').fill('Asha'); await p.getByLabel('Email').fill(`e${Date.now()}@example.com`); await p.getByLabel('Password').fill('correct horse'); await p.getByRole('button', { name: 'Create account' }).click()
  await p.getByRole('button', { name: 'User journey' }).click(); await expect(p.getByText('Opportunities')).toBeVisible()
  for (const [f, magic] of [['PNG', '\x89PNG'], ['SVG', '<svg'], ['PDF', '%PDF']] as const) {
    await p.getByRole('button', { name: 'Export' }).click(); const d = p.waitForEvent('download'); await p.getByRole('button', { name: f }).click()
    expect(readFileSync((await (await d).path())!).subarray(0, 4).toString('latin1')).toBe(magic)
  }
  await p.getByRole('button', { name: 'Share' }).click(); await p.getByRole('button', { name: 'New link: can edit' }).click(); const link = await p.getByLabel('Link: can edit').inputValue()
  const g = await (await browser.newContext()).newPage(); await g.goto(link); await g.getByLabel('Your name').fill('Tom'); await g.getByRole('button', { name: 'Join as guest' }).click()
  await expect(g.getByText('Opportunities')).toBeVisible(); await expect(p.locator('dialog')).toContainText('Tom')
})
