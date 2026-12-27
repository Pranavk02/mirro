import { expect, test } from '@playwright/test'
// Trace screenshots encode the viewport while we measure frame times.
test.use({ trace: 'off' })

test('2,000 objects: loads under 2 s and pans smoothly', async ({ browser, request }) => {
  const e = await (await request.post('/api/eval/session')).json(), types = ['sticky', 'rect', 'ellipse', 'sticky', 'text']
  const headers = { authorization: `Bearer ${e.editor_token}` }
  const t0 = Date.now()
  for (let i = 0; i < 2000; i += 50) await Promise.all(Array.from({ length: 50 }, (_, k) => request.post(`/api/boards/${e.board_id}/objects`, { headers, data: { type: types[(i + k) % 5], x: ((i + k) % 50) * 200, y: Math.floor((i + k) / 50) * 200, w: 180, h: 180, text: `Object ${i + k}` } })))
  const wrote = Date.now() - t0
  const p = await (await browser.newContext()).newPage()
  await p.addInitScript(() => { const t = setInterval(() => { if (document.querySelectorAll('.obj').length >= 2000) { clearInterval(t); requestAnimationFrame(() => setTimeout(() => { (window as any).ready = performance.now() })) } }, 5) })
  await p.goto(`/board/${e.board_id}?token=${e.viewer_token}`)
  await p.waitForFunction(() => (window as any).ready); const load = await p.evaluate(() => (window as any).ready as number)
  const pan = async (zoomOut: number) => {
    for (let i = 0; i < zoomOut; i++) await p.keyboard.press('ControlOrMeta+Equal')
    return p.evaluate(async () => {
      const el = document.querySelector('.canvas')!, gaps: number[] = []; let last = performance.now()
      for (let i = 0; i < 150; i++) { el.dispatchEvent(new WheelEvent('wheel', { deltaX: i < 75 ? 14 : -14, deltaY: 6, bubbles: true, cancelable: true })); await new Promise(requestAnimationFrame); const n = performance.now(); gaps.push(n - last); last = n }
      gaps.sort((a, b) => a - b); return { median: gaps[75]!, p95: gaps[142]! }
    })
  }
  const all = await pan(0), close = await pan(9)
  console.log(`writes 2000 in ${wrote} ms | load ${Math.round(load)} ms | pan, whole board: median ${all.median.toFixed(1)} p95 ${all.p95.toFixed(1)} ms | pan, zoomed in: median ${close.median.toFixed(1)} p95 ${close.p95.toFixed(1)} ms`)
  expect(load).toBeLessThan(2000); expect(all.p95).toBeLessThan(40); expect(close.p95).toBeLessThan(40)
})
