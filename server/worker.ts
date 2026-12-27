// AI worker. Takes jobs from Postgres, calls Claude, and lands the result as one CRDT edit through the sync server.
import { newId, type AiPlan, type Obj } from '../shared/board.ts'
import * as ai from './ai.ts'
import { clusterPlan, diagramPlan, summaryPlan } from './layout.ts'
import { db, emit, migrate, onShutdown, q, redis, syncOp, tx } from './lib.ts'

const LANES = Number(process.env.WORKER_LANES ?? 4)
const pub = redis()
type Job = { id: string; board_id: string; user_id: string; user_name: string; kind: 'cluster' | 'diagram' | 'summary' | 'critique'; input: any; attempts: number }
class UserError extends Error {}

const FIELDS = 'id,kind,status,stage,progress,result,error,user_id,user_name,created_at'
async function set(job: Job, f: Record<string, unknown>) {
  const k = Object.keys(f)
  const row = (await q(`UPDATE jobs SET beat_at=now()${k.length ? "," : ""}${k.map((c, i) => `${c}=$${i + 2}`).join(',')} WHERE id=$1 RETURNING ${FIELDS}`, [job.id, ...Object.values(f)]))[0]
  if (row) await emit(pub, job.board_id, { t: 'job', job: row })
}

const words = (o: Obj[]) => o.filter(v => v.text.trim() || v.type === 'connector')
async function run(job: Job) {
  let last = 0
  const progress = (f: number) => {
    if (Date.now() - last < 400) return
    last = Date.now()
    void set(job, { stage: 'Writing', progress: Math.round(20 + f * 65) }).catch(() => {})
  }
  const { objects } = await syncOp<{ objects: Obj[] }>(job.board_id, 'list')
  await set(job, { stage: 'Thinking', progress: 15 })
  let plan: AiPlan, label: string, result: object
  if (job.kind === 'cluster') {
    const chosen = new Set<string>(job.input.ids)
    const notes = objects.filter(o => o.type === 'sticky' && o.text.trim() && (!chosen.size || chosen.has(o.id)))
    if (notes.length < 2) throw new UserError('Select at least two sticky notes with text')
    if (notes.length > 500) throw new UserError('Select at most 500 sticky notes')
    const t = await ai.cluster(notes, progress)
    // Notes may have moved or gone while the model was thinking, so lay out against the current board.
    const now = (await syncOp<{ objects: Obj[] }>(job.board_id, 'list')).objects, still = new Set(now.map(o => o.id))
    const ids = notes.map(n => n.id).filter(id => still.has(id))
    if (!ids.length) throw new UserError('Those notes were deleted before the AI finished')
    plan = clusterPlan(now, ids, t)
    label = `Grouped ${ids.length} notes into ${plan.create.length} themes`
    result = { themes: plan.create.map(f => f.text) }
  } else if (job.kind === 'diagram') {
    const d = await ai.diagram(job.input.prompt, progress)
    if (!d.nodes.length) throw new UserError('No diagram came back. Try describing it in more detail.')
    plan = diagramPlan((await syncOp<{ objects: Obj[] }>(job.board_id, 'list')).objects, d, job.input.at)
    label = `Drew “${d.title}”`
    result = { title: d.title }
  } else if (job.kind === 'summary') {
    if (!words(objects).length) throw new UserError('The board has no text to summarise yet')
    const s = await ai.summary(words(objects), progress)
    plan = summaryPlan((await syncOp<{ objects: Obj[] }>(job.board_id, 'list')).objects, s)
    label = 'Summarised the board'
    result = s
  } else {
    if (!words(objects).length) throw new UserError('Draw a design first, then ask for a critique')
    const found = await ai.critique(words(objects), progress)
    await tx(async t => {
      // Lock the job row, so a retry cannot post the same comments twice.
      if ((await t.query(`SELECT 1 FROM jobs WHERE id=$1 AND result IS NULL FOR UPDATE`, [job.id])).rowCount !== 1) return
      for (const f of found) await t.query(`INSERT INTO comments (id,board_id,object_id,author_name,body) VALUES ($1,$2,$3,'Mirro AI',$4)`, [newId(), job.board_id, f.object, f.comment])
      await t.query('UPDATE jobs SET result=$2 WHERE id=$1', [job.id, JSON.stringify({ comments: found.length })])
    })
    await emit(pub, job.board_id, { t: 'comments' })
    return set(job, { status: 'done', stage: `Left ${found.length} comments`, progress: 100 })
  }
  await set(job, { stage: 'Placing on the board', progress: 90 })
  const box = plan.create.filter(o => o.type === 'frame')
  await syncOp(job.board_id, 'ai', { jobId: job.id, meta: { label, by: job.user_id, byName: job.user_name }, plan })
  await set(job, { status: 'done', stage: label, progress: 100, result: JSON.stringify({ ...result, focus: box.map(o => o.id) }) })
}

let stopping = false
async function lane() {
  while (!stopping) {
    let job: Job | undefined
    try {
      // SKIP LOCKED lets many workers share the queue. A job whose worker died is picked up again after 90 s.
      job = (await q<Job>(`UPDATE jobs SET status='running',attempts=attempts+1,beat_at=now(),stage='Reading the board',progress=5
        WHERE id=(SELECT id FROM jobs WHERE status='queued' OR (status='running' AND beat_at<now()-interval '90 seconds') ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`))[0]
    } catch (e) { console.error('claim', (e as Error).message) }
    if (!job) { await new Promise(r => setTimeout(r, 400)); continue }
    const beat = setInterval(() => void q('UPDATE jobs SET beat_at=now() WHERE id=$1', [job!.id]).catch(() => {}), 20_000)
    try {
      if (job.attempts > 3) throw new UserError('This job kept failing. Try again.')
      await set(job, {})
      await run(job)
    } catch (e) {
      const known = e instanceof UserError
      if (!known) console.error('job', job.id, job.kind, e)
      await set(job, { status: 'failed', stage: 'Failed', error: known ? e.message : `The AI request failed: ${(e as Error).message.slice(0, 200)}` }).catch(() => {})
    } finally { clearInterval(beat) }
  }
}
await migrate()
console.log(`worker ready, ${LANES} lanes`)
const lanes = Array.from({ length: LANES }, lane)
onShutdown(async () => { stopping = true; await Promise.race([Promise.all(lanes), new Promise(r => setTimeout(r, 7000))]); pub.disconnect(); await db.end() })
