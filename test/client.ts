// A headless board client speaking the real WebSocket protocol.
import { WebSocket } from 'ws'
import * as Y from 'yjs'
import * as sync from 'y-protocols/sync'
import * as enc from 'lib0/encoding'
import * as dec from 'lib0/decoding'
import { MSG } from '../shared/protocol.ts'

export const until = async (f: () => unknown, what: string, ms = 8000) => { for (const t = Date.now(); !(await f());) { if (Date.now() - t > ms) throw new Error(`timed out waiting for ${what}`); await new Promise(r => setTimeout(r, 25)) } }
export async function join(wsBase: string, board: string, token: string, doc = new Y.Doc()) {
  const ws = new WebSocket(`${wsBase}/sync/${board}`)
  const c = { ws, doc, role: '', synced: false, denied: 0, acked: 0, code: 0, close: () => ws.close() }
  const send = (t: number, f: (e: enc.Encoder) => void) => { const e = enc.createEncoder(); enc.writeVarUint(e, t); f(e); if (ws.readyState === 1) ws.send(enc.toUint8Array(e)) }
  doc.on('update', (u: Uint8Array, o: unknown) => { if (o !== c) send(MSG.sync, e => sync.writeUpdate(e, u)) })
  ws.on('open', () => ws.send(JSON.stringify({ token })))
  ws.on('error', () => {})
  ws.on('close', code => { c.code = code })
  ws.on('message', (d: Buffer, bin: boolean) => {
    if (!bin) { c.role = JSON.parse(d.toString()).role; return send(MSG.sync, e => sync.writeSyncStep1(e, doc)) }
    const r = dec.createDecoder(new Uint8Array(d)), t = dec.readVarUint(r)
    if (t === MSG.sync) {
      const reply = enc.createEncoder(); enc.writeVarUint(reply, MSG.sync)
      const kind = sync.readSyncMessage(r, reply, doc, c)
      if (kind === 0 && (c.role === 'owner' || c.role === 'editor')) ws.send(enc.toUint8Array(reply))
      if (kind === 1) c.synced = true
    } else if (t === MSG.denied) c.denied++
    else if (t === MSG.ack) c.acked += dec.readVarUint(r)
  })
  await until(() => c.synced || c.code, 'sync')
  return c
}
