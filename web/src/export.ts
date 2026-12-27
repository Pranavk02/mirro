// One SVG writer. PNG and PDF are made from its output.
import { bounds, ends, type Obj } from '../../shared/board.ts'
import { fontSize, LINE, paint } from './style.ts'

const esc = (s: string) => s.replace(/[<>&"]/g, c => `&#${c.charCodeAt(0)};`).replace(/[\0-\x08\x0b\x0c\x0e-\x1f]/g, '')
const FONT = 'Helvetica, Arial, sans-serif'
let ctx: CanvasRenderingContext2D | undefined
function wrap(text: string, width: number, size: number) {
  ctx ??= document.createElement('canvas').getContext('2d')!
  ctx.font = `${size}px ${FONT}`
  return text.split('\n').flatMap(line => {
    const out: string[] = []
    let cur = ''
    for (let word of line.split(/(?<=\s)/)) {
      if (cur && ctx!.measureText(cur + word.trimEnd()).width > width) { out.push(cur); cur = '' }
      while (ctx!.measureText(word).width > width && word.length > 1) { let n = word.length - 1; while (n > 1 && ctx!.measureText(word.slice(0, n)).width > width) n--; out.push(word.slice(0, n)); word = word.slice(n) }
      cur += word
    }
    return [...out, cur]
  })
}

export function toSvg(objs: Obj[]) {
  const by = new Map(objs.map(o => [o.id, o])), sorted = [...objs].sort((a, b) => a.z - b.z || (a.id < b.id ? -1 : 1))
  const wire = (o: Obj) => ends(o, i => by.get(i))
  const b = bounds(objs.map(o => { if (o.type !== 'connector') return o.type === 'frame' ? { ...o, y: o.y - 30, h: o.h + 30 } : o; const [x, y, X, Y] = wire(o); return { x, y, w: X - x, h: Y - y } })) ?? { x: 0, y: 0, w: 400, h: 300 }
  const W = Math.ceil(b.w + 80), H = Math.ceil(b.h + 80)
  const lines = (o: Obj, size: number, w: number, x: number, anchor: string, top: boolean) => {
    const l = wrap(o.text, w, size), lh = size * LINE, y0 = top ? o.y + size : o.y + o.h / 2 - (l.length * lh) / 2 + size
    return `<text font-size="${size}" text-anchor="${anchor}" fill="#14343b">${l.map((t, i) => `<tspan x="${x}" y="${y0 + i * lh}">${esc(t) || ' '}</tspan>`).join('')}</text>`
  }
  const body = [
    ...sorted.filter(o => o.type === 'frame').map(o => `<rect x="${o.x}" y="${o.y}" width="${o.w}" height="${o.h}" rx="10" fill="#fff" fill-opacity=".6" stroke="${o.color ? paint(o)[1] : '#a9b6bb'}" stroke-width="2"/><text x="${o.x + 4}" y="${o.y - 10}" font-size="16" font-weight="600" fill="#14343b">${esc(o.text || 'Frame')}</text>`),
    ...sorted.filter(o => o.type === 'connector').map(o => {
      const [x, y, X, Y] = wire(o), mx = (x + X) / 2, my = (y + Y) / 2, w = o.text.length * 7.4 + 12
      return `<path d="M${x} ${y}L${X} ${Y}" stroke="#3d555c" stroke-width="2" fill="none" marker-end="url(#a)"/>${o.text ? `<rect x="${mx - w / 2}" y="${my - 11}" width="${w}" height="22" rx="5" fill="#f3f6f7"/><text x="${mx}" y="${my + 4.5}" font-size="13" text-anchor="middle" fill="#14343b">${esc(o.text)}</text>` : ''}`
    }),
    ...sorted.filter(o => o.type !== 'connector' && o.type !== 'frame').map(o => {
      const [fill, edge] = paint(o), size = fontSize(o)
      if (o.type === 'text') return lines(o, size, o.w, o.x, 'start', true)
      const shape = o.type === 'ellipse' ? `<ellipse cx="${o.x + o.w / 2}" cy="${o.y + o.h / 2}" rx="${o.w / 2}" ry="${o.h / 2}" fill="${fill}" stroke="${edge}" stroke-width="2"/>`
        : `<rect x="${o.x}" y="${o.y}" width="${o.w}" height="${o.h}" rx="${o.type === 'sticky' ? 3 : 10}" fill="${fill}"${o.type === 'sticky' ? '' : ` stroke="${edge}" stroke-width="2"`}/>`
      return shape + (o.text ? lines(o, size, o.w - (o.type === 'ellipse' ? o.w * 0.28 : 24), o.x + o.w / 2, 'middle', false) : '')
    }),
  ]
  return { W, H, svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="${b.x - 40} ${b.y - 40} ${W} ${H}" font-family="${FONT}"><defs><marker id="a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="#3d555c"/></marker></defs><rect x="${b.x - 40}" y="${b.y - 40}" width="${W}" height="${H}" fill="#f3f6f7"/>${body.join('')}</svg>` }
}

async function raster(objs: Obj[]) {
  const { svg, W, H } = toSvg(objs), k = Math.min(2, 8000 / Math.max(W, H)), c = document.createElement('canvas')
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' })), img = new Image()
  try { img.src = url; await img.decode() } finally { URL.revokeObjectURL(url) }
  c.width = Math.round(W * k); c.height = Math.round(H * k)
  c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height)
  return { c, W, H }
}
const blob = (c: HTMLCanvasElement, type: string) => new Promise<Blob>((ok, no) => c.toBlob(b => b ? ok(b) : no(new Error('The board is too large to export as an image')), type, 0.92))

/** A one-page PDF holding the board as a JPEG: five objects, no library needed. */
export function pdf(jpeg: Uint8Array, pw: number, ph: number, W: number, H: number) {
  const parts: (string | Uint8Array)[] = [], at: number[] = []
  let n = 0
  const put = (p: string | Uint8Array) => { parts.push(p); n += p.length }
  const obj = (s: string, data?: Uint8Array) => { at.push(n); put(`${at.length} 0 obj\n${s}\n`); if (data) { put('stream\n'); put(data); put('\nendstream\n') } put('endobj\n') }
  // PDF pages are limited to 14400 units a side.
  const k = Math.min(1, 14000 / Math.max(W, H)), w = Math.round(W * k), h = Math.round(H * k), draw = `q ${w} 0 0 ${h} 0 0 cm /I Do Q`
  put('%PDF-1.4\n')
  obj('<</Type/Catalog/Pages 2 0 R>>'); obj('<</Type/Pages/Kids[3 0 R]/Count 1>>')
  obj(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${w} ${h}]/Contents 4 0 R/Resources<</XObject<</I 5 0 R>>>>>>`)
  obj(`<</Length ${draw.length}>>`, new TextEncoder().encode(draw))
  obj(`<</Type/XObject/Subtype/Image/Width ${pw}/Height ${ph}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode/Length ${jpeg.length}>>`, jpeg)
  const x = n
  put(`xref\n0 6\n0000000000 65535 f \n${at.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<</Size 6/Root 1 0 R>>\nstartxref\n${x}\n%%EOF`)
  return new Blob(parts as BlobPart[], { type: 'application/pdf' })
}

export async function download(objs: Obj[], title: string, as: 'png' | 'svg' | 'pdf') {
  let out: Blob
  if (as === 'svg') out = new Blob([toSvg(objs).svg], { type: 'image/svg+xml' })
  else {
    const { c, W, H } = await raster(objs)
    out = as === 'png' ? await blob(c, 'image/png') : pdf(new Uint8Array(await (await blob(c, 'image/jpeg')).arrayBuffer()), c.width, c.height, W, H)
  }
  const a = document.createElement('a')
  a.href = URL.createObjectURL(out); a.download = `${title.replace(/[^\p{L}\p{N} _-]+/gu, '').trim() || 'board'}.${as}`
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000)
}
