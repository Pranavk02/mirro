import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Y from 'yjs'
import { applyAi, createObj, ends, objectsOf, overlaps, patchObj, readAll, redoAi, replaceAll, setText, undoAi, type Obj } from '../shared/board.ts'
import { clusterPlan, diagramPlan, summaryPlan } from '../server/layout.ts'

const pair = () => { const a = new Y.Doc(), b = new Y.Doc(); return { a, b, sync() { Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b))); Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a))) } } }
const get = (d: Y.Doc, id: string) => readAll(d).find(o => o.id === id)!
const sticky = (id: string, x = 0, text = id): Obj => ({ id, type: 'sticky', x, y: 0, w: 180, h: 180, text, z: 1 })

test('concurrent edits to different fields and the same text all survive', () => {
  const { a, b, sync } = pair()
  createObj(a, sticky('n', 0, 'hello world')); sync()
  patchObj(a, 'n', { x: 50, text: 'hello brave world' }); patchObj(b, 'n', { color: 'blue', text: 'hello world!' }); sync()
  assert.deepEqual(get(a, 'n'), get(b, 'n'))
  assert.equal(get(a, 'n').text, 'hello brave world!'); assert.equal(get(a, 'n').x, 50); assert.equal(get(a, 'n').color, 'blue')
})
test('setText handles repeats, emoji and clearing', () => {
  const t = new Y.Doc().getText('t')
  for (const s of ['aaa', 'aa', 'aaaa', 'x😀y', 'x😀😀y', '', 'end']) { setText(t, s); assert.equal(t.toString(), s) }
})
test('AI edit applies once, undoes and redoes from any replica, and keeps later human moves', () => {
  const { a, b, sync } = pair()
  createObj(a, sticky('p', 0)); createObj(a, sticky('q', 10)); sync()
  const plan = { create: [{ id: 'f', type: 'frame' as const, x: 0, y: 0, w: 9, h: 9, text: 'Theme' }], update: [{ id: 'p', fields: { x: 500 } }, { id: 'q', fields: { x: 600 } }, { id: 'gone', fields: { x: 1 } }] }
  assert.ok(applyAi(a, 'j', { label: '', by: 'u', byName: 'U' }, plan)); assert.ok(!applyAi(a, 'j', { label: '', by: 'u', byName: 'U' }, plan)); sync()
  patchObj(b, 'q', { x: 777 }); patchObj(a, 'f', { text: 'Renamed' }); sync()
  undoAi(a, 'j'); undoAi(b, 'j'); sync() // two people press undo at once
  assert.deepEqual(readAll(a).map(o => [o.id, o.x]).sort(), [['p', 0], ['q', 777]]); assert.deepEqual(readAll(a), readAll(b))
  assert.ok(!undoAi(a, 'j')); assert.ok(redoAi(b, 'j')); sync()
  assert.equal(get(a, 'f').text, 'Renamed'); assert.equal(get(a, 'p').x, 500); assert.equal(get(a, 'q').x, 777)
})
test('restore makes the board equal to the version', () => {
  const d = new Y.Doc()
  createObj(d, sticky('a')); createObj(d, sticky('b'))
  const v = readAll(d)
  patchObj(d, 'a', { text: 'changed', color: 'red' }); objectsOf(d).delete('b'); createObj(d, sticky('c'))
  replaceAll(d, v)
  const s = (o: Obj[]) => [...o].sort((x, y) => (x.id < y.id ? -1 : 1))
  assert.deepEqual(s(readAll(d)), s(v))
})
test('malformed objects are skipped, not thrown', () => {
  const d = new Y.Doc(), o = objectsOf(d)
  o.set('x', 5 as any); const m = new Y.Map<unknown>(); m.set('type', 'sticky'); m.set('x', 'NaN'); o.set('y', m)
  assert.deepEqual(readAll(d).map(v => [v.id, v.x]), [['y', 0]])
})
test('cluster layout places every note exactly once, without overlaps', () => {
  const notes = Array.from({ length: 23 }, (_, i) => sticky(`n${i}`, i * 30)), wall = { ...sticky('wall', 100), type: 'rect' as const }
  const ids = notes.map(n => n.id)
  const p = clusterPlan([...notes, wall], ids, { themes: [{ label: 'A', notes: ids.slice(0, 9) }, { label: 'B', notes: [...ids.slice(5, 15), 'fake'] }, { label: 'none', notes: [] }] })
  assert.deepEqual(p.update.map(u => u.id).sort(), [...ids].sort()); assert.deepEqual(p.create.map(f => f.text), ['A', 'B', 'Other'])
  const boxes = p.update.map(u => ({ x: u.fields.x!, y: u.fields.y!, w: 180, h: 180 }))
  boxes.forEach((b, i) => { boxes.slice(i + 1).forEach(c => assert.ok(!overlaps(b, c))); assert.ok(!overlaps(b, wall)) })
})
test('diagram layout survives cycles, unknown ids and duplicates', () => {
  const n = (id: string) => ({ id, label: id, kind: 'service' }), e = (from: string, to: string) => ({ from, to, label: '' })
  const p = diagramPlan([], { title: 'T', nodes: [n('a'), n('b'), n('c'), n('a'), n('alone')], edges: [e('a', 'b'), e('b', 'c'), e('c', 'a'), e('a', 'zzz'), e('b', 'b')] })
  const shapes = p.create.filter(o => o.type === 'rect'), wires = p.create.filter(o => o.type === 'connector')
  assert.equal(shapes.length, 4); assert.equal(wires.length, 3)
  shapes.forEach((s, i) => shapes.slice(i + 1).forEach(t => assert.ok(!overlaps(s as Obj, t as Obj))))
  assert.ok(wires.every(w => shapes.some(s => s.id === w.from) && shapes.some(s => s.id === w.to)))
})
test('summary keeps action items; connector ends stop at the shape edge', () => {
  assert.equal(summaryPlan([], { title: 't', summary: 's', key_points: ['k'], open_questions: [], action_items: [{ task: 'Do it', owner: 'Mei' }] }).create.filter(o => o.type === 'sticky')[0]!.text, 'Do it\n\nMei')
  const o = { a: sticky('a', 0), b: sticky('b', 500) } as Record<string, Obj>
  assert.deepEqual(ends({ ...sticky('c'), type: 'connector', from: 'a', to: 'b' }, i => o[i]), [184, 90, 496, 90])
})
