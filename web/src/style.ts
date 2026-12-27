import type { Obj } from '../../shared/board.ts'
export const PALETTE: Record<string, [string, string]> = { // fill, darker edge
  yellow: ['#ffe066', '#d9b92e'], orange: ['#ffc078', '#e0913a'], pink: ['#ffa8c5', '#e0739a'], purple: ['#d0bfff', '#9c82e0'],
  blue: ['#a5d8ff', '#5ca9df'], green: ['#b2f2bb', '#62bd70'], gray: ['#e3e8ea', '#a3afb4'], white: ['#ffffff', '#5d6d73'],
}
/** Fill and edge for an object. Anything that is not a known name or a hex colour falls back to the default. */
export function paint(o: Obj): [string, string] {
  const c = o.color
  if (c && Object.hasOwn(PALETTE, c)) return PALETTE[c]!
  if (c && /^#([\da-f]{3}|[\da-f]{6})$/i.test(c)) return [c, c]
  return PALETTE[o.type === 'sticky' ? 'yellow' : 'white']!
}
/** Text size that suits the object: stickies and shapes shrink long text, text objects scale with their height. */
export function fontSize(o: Obj): number {
  const n = o.text.length
  if (o.type === 'text') return !o.text.includes('\n') && n * o.h * 0.32 < o.w ? Math.min(96, Math.max(14, o.h * 0.6)) : 16
  const inset = o.type === 'ellipse' ? 0.5 : 0.78
  return Math.round(Math.max(11, Math.min(22, Math.sqrt((Math.abs(o.w * o.h) * inset) / ((n + 6) * 0.95)))))
}
export const LINE = 1.35
