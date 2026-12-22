// action 'aircon' of /api/pms-task (3 Dec 2026, Khairul): the PMS Aircon Service units that are due for a service get a card
// in the TMS workspace "Aircon Services", one board per PMS property. See docs/PMS_LINK.md, "Aircon services".
//
// The PMS sends only a property ID. The property, its units and its service records are read here from the PMS with the
// CALLER's token, so the PMS rules decide what they may see, and nothing the caller sends can change what is copied.
//
//   - Due = at least one aircon of the unit is Overdue or Due soon (next service within 30 days), the same sums as the PMS
//     page (src/lib/aircon.js there, copied below). A unit whose aircons were never serviced does NOT get a card.
//   - One card per unit per service round: id aircon-<hash of unitId>-<due date> (cardId below), on the property's board (id aircon-<propertyId>,
//     made the first time the property has a due unit, columns TODO, DOING, DONE). While a unit has an open card, that card
//     is kept up to date (title, due date, checklist) instead of a new one being made.
//   - Checklist: one line per aircon of the unit, ticked when the PMS has a service for it and its next service is more than
//     30 days away. It follows the PMS on every sync (ticks made by hand in the TMS are put back).
//   - Every aircon ticked: the card moves to the done column. A card moved to done in the TMS while the PMS has no service
//     record yet goes back to the first open column on the next sync. Cards people moved to DOING (or a column they added)
//     stay there until done.
//   - A service recorded for a unit with nothing due (a first service, or an early one) makes a card straight in the done
//     column (10 Dec 2026): id aircon-<hash>-done-<service date>. Only services dated in the last 30 days, so old history
//     does not fill the board. Never changed afterwards.
//   - One way, PMS -> TMS. Assignees, priority, comments and attachments stay in the TMS only.
import { addActivities } from './_lib/activity.js'
import { getServices, readPmsDoc, text, HttpError, PMS_PROJECT, isDirectorRole } from './_lib/pms.js'
import { boardColumns, endPosition, commitOrConflict } from './_lib/board.js'
import { liveColumns } from './_lib/issueStatus.js'
import { plain } from './_pms-issues.js'
import { createHash } from 'node:crypto'

// A card's id. PMS unit ids are "<propertyId>_<unitCode>", but a task id must have no "_" (its activity records are
// "<taskId>_<slot>" and firestore.rules splits on "_"), so the unit id goes in as a short hash. (3 Dec 2026: the first
// version used the unit id itself, and those cards could not be edited in the browser.)
export const cardId = (unitId, due) => `aircon-${createHash('sha1').update(String(unitId)).digest('hex').slice(0, 16)}-${due}`

export const AIRCON_WORKSPACE = 'Aircon Services'
export const AIRCON_LINK_TYPE = 'aircon'
const DEFAULT_PROJECT_ID = 'general'
const ID = /^[A-Za-z0-9_-]{1,100}$/
const DAY = /^\d{4}-\d{2}-\d{2}$/
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const niceDay = (s) => (DAY.test(s || '') ? `${+s.slice(8, 10)} ${MON[+s.slice(5, 7) - 1]} ${s.slice(0, 4)}` : '')
const dayTs = (s, Timestamp) => (DAY.test(s || '') ? Timestamp.fromDate(new Date(`${s}T00:00:00+08:00`)) : null)
// Today in Malaysia, 'YYYY-MM-DD'
export const myToday = (now = Date.now()) => new Date(now + 8 * 3600e3).toISOString().slice(0, 10)
const squash = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase()

// Who may sync: as canAircon() on the PMS (Directors, Operations, the custom role named "Maintenance")
export const mayAircon = (me) => isDirectorRole(me.role) || me.role === 'operations' || squash(me.roleName) === 'maintenance'

// ----- the PMS sums (same as the PMS src/lib/aircon.js; keep both in step) -----
const SERVICE_MONTHS = 6, DUE_SOON_DAYS = 30
export function nextService(ymd, months = SERVICE_MONTHS) {
  if (!DAY.test(ymd || '')) return ''
  const [y, m, d] = ymd.split('-').map(Number)
  const total = y * 12 + (m - 1) + months, ny = Math.floor(total / 12), nm = total % 12 + 1
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate()
  return `${ny}-${String(nm).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`
}
export function serviceStatus(lastYmd, todayYmd) {
  const next = nextService(lastYmd)
  if (!next) return 'ok'
  if (next < todayYmd) return 'overdue'
  const soon = new Date(Date.parse(todayYmd + 'T00:00:00Z') + DUE_SOON_DAYS * 86400e3).toISOString().slice(0, 10)
  return next <= soon ? 'soon' : 'ok'
}
export function airconsOf(u) {
  if (Array.isArray(u?.airconList) && u.airconList.length) return u.airconList.map((a) => ({ id: String(a.id), name: text(a.name, 40) || 'Aircon', ...(a.added ? { added: a.added } : {}) }))
  const n = Number(u?.aircons) > 0 ? Math.floor(Number(u.aircons)) : 0
  if (!n) return [{ id: 'a1', name: 'Aircon' }]
  return Array.from({ length: Math.min(n, 50) }, (_, i) => ({ id: 'a' + (i + 1), name: 'Aircon ' + (i + 1) }))
}
const recordCovers = (r, a) => (Array.isArray(r.airconIds) ? r.airconIds.includes(a.id) : !a.added)
// records: this unit's records, newest first -> each aircon with last service date, next date and status
export function unitAircons(u, records, todayYmd) {
  return airconsOf(u).map((a) => {
    const last = records.find((r) => recordCovers(r, a)) || null
    const lastDay = last?.serviceDate || ''
    return { ...a, last: lastDay, next: last ? nextService(lastDay) : '', status: last ? serviceStatus(lastDay, todayYmd) : 'never' }
  })
}
// The unit is due: an aircon Overdue or Due soon. Never-serviced aircons alone don't make a card (Khairul, 3 Dec 2026).
export const dueAircons = (list) => list.filter((a) => a.status === 'overdue' || a.status === 'soon')
// Ticked on the card: serviced in this round (next service more than 30 days away)
export const airconDone = (a) => a.status === 'ok'

// ----- reading the PMS as the caller -----
// One collection filtered by one field (e.g. units where propertyId == X), all of it: [{ id, ...plain fields }]
async function queryPms(collectionId, field, value, idToken) {
  const url = `https://firestore.googleapis.com/v1/projects/${PMS_PROJECT}/databases/(default)/documents:runQuery`
  const r = await getServices().fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${idToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredQuery: { from: [{ collectionId }], where: { fieldFilter: { field: { fieldPath: field }, op: 'EQUAL', value: { stringValue: value } } } } }),
  })
  if (!r.ok) throw new HttpError(403, `You cannot read this property's ${collectionId === 'units' ? 'units' : 'aircon service records'} in the PMS`)
  const rows = await r.json()
  return (Array.isArray(rows) ? rows : []).filter((x) => x?.document?.name)
    .map((x) => ({ id: String(x.document.name).split('/').pop(), ...(plain({ mapValue: { fields: x.document.fields || {} } }) || {}) }))
}

// ----- the TMS side -----
// The workspace: AIRCON_WORKSPACE_ID if set, otherwise the (not archived) workspace named "Aircon Services" (capitals and
// spaces ignored)
async function airconWorkspace(db) {
  const fixed = process.env.AIRCON_WORKSPACE_ID
  if (fixed) {
    const s = await db.collection('workspaces').doc(fixed).get()
    if (s.exists) return { id: fixed, ...s.data() }
  }
  const snap = await db.collection('workspaces').get()
  const w = snap.docs.map((d) => ({ id: d.id, ...d.data() })).find((x) => !x.archived && squash(x.name) === squash(AIRCON_WORKSPACE))
  if (!w) throw new HttpError(409, `There is no "${AIRCON_WORKSPACE}" workspace in the task system`)
  return w
}

// The property's board in the workspace: found by PMS property ID, made when there is none (id aircon-<propertyId>)
const BOARD_COLUMNS = [{ name: 'TODO', color: 'sky' }, { name: 'DOING', color: 'honey' }, { name: 'DONE', color: 'sage', isDone: true }]
async function boardFor(db, FieldValue, ws, propertyId, propertyName) {
  const boards = (await db.collection('boards').where('workspaceId', '==', ws.id).get()).docs.map((d) => ({ id: d.id, ...d.data() }))
  const found = boards.find((b) => !b.archived && b.pmsPropertyId === propertyId)
  if (found) return found
  const ref = db.collection('boards').doc(`aircon-${propertyId}`)
  const old = await ref.get()
  if (old.exists) {
    if (old.data().archived) await ref.update({ archived: false, updatedAt: FieldValue.serverTimestamp() })
    return { id: ref.id, ...old.data(), archived: false }
  }
  const now = FieldValue.serverTimestamp()
  const board = {
    workspaceId: ws.id, name: propertyName, description: 'Made by the PMS: units due for an aircon service',
    background: { type: 'color', color: 'sky' }, archived: false, members: {}, pmsPropertyId: propertyId,
    createdBy: 'pms', createdAt: now, updatedAt: now,
  }
  const batch = db.batch()
  batch.create(ref, board)
  BOARD_COLUMNS.forEach((c, i) => batch.set(db.collection('columns').doc(), {
    boardId: ref.id, name: c.name, position: (i + 1) * 1000, isDone: !!c.isDone, color: c.color, archived: false, limit: null, createdAt: now,
  }))
  try { await batch.commit() } catch (e) {
    if (e?.code === 6 || e?.code === 'already-exists') { const s = await ref.get(); return { id: ref.id, ...s.data() } } // made a moment ago
    throw e
  }
  return { id: ref.id, ...board }
}

// The department named "Maintenance" when there is one, else Operations
async function airconDepartment(db) {
  try {
    const snap = await db.collection('departments').get()
    const d = snap.docs.find((x) => squash(x.data().name) === 'maintenance' && !x.data().gone)
    return d ? d.id : 'operation'
  } catch { return 'operation' }
}

// What the card should say for this unit now
function cardFor(unit, list, due, propertyName) {
  const line = (a) => `${a.name}: ${a.last ? `last serviced ${niceDay(a.last)}, next ${niceDay(a.next)}` : 'never serviced'}`
    + ({ overdue: ' (overdue)', soon: ' (due soon)', ok: ' (serviced)', never: '' }[a.status] || '')
  return {
    title: `${unit.unitCode}: aircon service due ${niceDay(due)}`,
    description: [`${propertyName}, unit ${unit.unitCode}.`, '', ...list.map(line), '',
      'Record the service on the PMS Aircon Service page. This card follows it: each aircon is ticked once it is serviced, and the card goes to DONE when all are.'].join('\n'),
    subtasks: list.map((a) => ({ id: `ac-${a.id}`, title: a.name, done: airconDone(a) })),
    labels: ['PMS', 'Aircon', unit.unitCode],
  }
}
const sameSubtasks = (a = [], b = []) => a.length === b.length && a.every((s, i) => s.id === b[i].id && s.title === b[i].title && !!s.done === !!b[i].done)
const msOf = (t) => t?.toMillis?.() ?? t?.toDate?.()?.getTime?.() ?? null

// A card for a unit that has none open: made at the end of the board's first open column
async function createCard(db, FieldValue, Timestamp, me, ctx, unit, list, due) {
  const { board, columns, departmentId, propertyId, propertyName, workspaceId } = ctx
  const column = liveColumns(columns).find((c) => !c.isDone)
  if (!column) throw new HttpError(409, `The board "${board.name}" has no open column`)
  const c = cardFor(unit, list, due, propertyName)
  const now = FieldValue.serverTimestamp()
  const ref = db.collection('tasks').doc(cardId(unit.id, due))
  const batch = db.batch()
  batch.create(ref, {
    projectId: DEFAULT_PROJECT_ID, boardId: board.id, workspaceId,
    columnId: column.id, status: column.name.toUpperCase(), position: await endPosition(db, column.id),
    title: c.title, description: c.description, category: '', departmentId, priority: 'medium',
    assignedTo: [], subtasks: c.subtasks, labels: c.labels, attachments: [],
    startDate: null, dueDate: dayTs(due, Timestamp), estimatedHours: null, completedAt: null,
    pmsLink: { type: AIRCON_LINK_TYPE, id: unit.id }, pmsKey: `${AIRCON_LINK_TYPE}:${unit.id}`, source: 'pms',
    airconPropertyId: propertyId, airconUnitId: unit.id, airconDue: due,
    createdBy: me.uid, createdByName: me.name, createdAt: now, updatedAt: now, activitySeq: 1,
  })
  addActivities(db, FieldValue, batch, ref.id, 0, me, [['created', `${c.title} (PMS Aircon Service)`]])
  try { await batch.commit() } catch (e) {
    if (e?.code === 6 || e?.code === 'already-exists') return 'unchanged' // made a moment ago by another sync
    throw e
  }
  return 'created'
}

// 10 Dec 2026 (Khairul): the work done, as a card straight in the done column
const RECENT_DAYS = 30
export const doneCardId = (unitId, day) => cardId(unitId, `done-${day}`)
async function createDoneCard(db, FieldValue, Timestamp, me, ctx, unit, list, lastDay) {
  const { board, columns, departmentId, propertyId, propertyName, workspaceId } = ctx
  const column = liveColumns(columns).find((c) => c.isDone)
  if (!column) return null // a board someone left without a done column
  const c = cardFor(unit, list, [], propertyName)
  const title = `${unit.unitCode}: aircon serviced ${niceDay(lastDay)}`
  const now = FieldValue.serverTimestamp()
  const ref = db.collection('tasks').doc(doneCardId(unit.id, lastDay))
  const batch = db.batch()
  batch.create(ref, {
    projectId: DEFAULT_PROJECT_ID, boardId: board.id, workspaceId,
    columnId: column.id, status: column.name.toUpperCase(), position: await endPosition(db, column.id),
    title, description: c.description, category: '', departmentId, priority: 'medium',
    assignedTo: [], subtasks: c.subtasks, labels: c.labels, attachments: [],
    startDate: null, dueDate: dayTs(lastDay, Timestamp), estimatedHours: null, completedAt: now,
    pmsLink: { type: AIRCON_LINK_TYPE, id: unit.id }, pmsKey: `${AIRCON_LINK_TYPE}:${unit.id}`, source: 'pms',
    airconPropertyId: propertyId, airconUnitId: unit.id, airconDue: lastDay,
    createdBy: me.uid, createdByName: me.name, createdAt: now, updatedAt: now, activitySeq: 1,
  })
  addActivities(db, FieldValue, batch, ref.id, 0, me, [['created', `${title} (PMS Aircon Service)`]])
  try { await batch.commit() } catch (e) {
    if (e?.code === 6 || e?.code === 'already-exists') return null // made already
    throw e
  }
  return 'recorded'
}

// Brings one card in step with the unit: an open card, or a done card of the same round that the PMS says is not finished.
async function updateCard(db, FieldValue, Timestamp, me, ctx, snap, unit, list, due) {
  const t = snap.data()
  const columns = t.boardId === ctx.board?.id ? ctx.columns : await boardColumns(db, t.boardId)
  const live = liveColumns(columns)
  const here = columns.find((c) => c.id === t.columnId) || null
  const c = cardFor(unit, list, due, ctx.propertyName)
  const changes = {}
  const logs = []
  const allDone = c.subtasks.length > 0 && c.subtasks.every((s) => s.done)

  if (!sameSubtasks(t.subtasks, c.subtasks)) {
    changes.subtasks = c.subtasks
    logs.push(['updated', `checklist synced from the PMS (${c.subtasks.filter((s) => s.done).length} of ${c.subtasks.length} serviced)`])
  }
  if (!allDone) {
    if (c.title !== t.title) { changes.title = c.title; logs.push(['updated', 'title synced from the PMS']) }
    if (due !== t.airconDue || msOf(t.dueDate) !== msOf(dayTs(due, Timestamp))) {
      Object.assign(changes, { airconDue: due, dueDate: dayTs(due, Timestamp) })
      logs.push(['updated', `due date ${niceDay(due)} (from the PMS)`])
    }
  }
  if (c.description !== (t.description ?? '')) changes.description = c.description
  if (JSON.stringify(c.labels) !== JSON.stringify(t.labels ?? [])) changes.labels = c.labels

  if (allDone && !here?.isDone) {
    const done = live.find((x) => x.isDone)
    if (done) {
      Object.assign(changes, { columnId: done.id, status: done.name.toUpperCase(), position: await endPosition(db, done.id) })
      logs.push(['moved', `to ${done.name} (every aircon serviced in the PMS)`])
    }
    if (!t.completedAt) changes.completedAt = FieldValue.serverTimestamp()
  } else if (!allDone && (here?.isDone || t.completedAt)) {
    const open = live.find((x) => !x.isDone)
    if (open && here?.isDone) {
      Object.assign(changes, { columnId: open.id, status: open.name.toUpperCase(), position: await endPosition(db, open.id) })
      logs.push(['moved', `back to ${open.name} (the PMS has no service for every aircon yet)`])
    }
    changes.completedAt = null
  }

  if (!Object.keys(changes).length) return 'unchanged'
  const batch = db.batch()
  const activitySeq = logs.length ? addActivities(db, FieldValue, batch, snap.id, t.activitySeq, me, logs) : t.activitySeq
  batch.update(snap.ref ?? db.collection('tasks').doc(snap.id), { ...changes, ...(activitySeq ? { activitySeq } : {}), updatedAt: FieldValue.serverTimestamp() },
    snap.updateTime ? { lastUpdateTime: snap.updateTime } : undefined)
  await commitOrConflict(batch)
  if (changes.completedAt === null) return 'reopened'
  return allDone && !t.completedAt ? 'completed' : 'updated'
}

// A card removed with its activity records and comments (as a deleted PMS ticket's card in _pms-issues.js)
async function removeCard(db, snap) {
  const acts = await db.collection('task_activities').where('taskId', '==', snap.id).get()
  for (let i = 0; i < acts.docs.length; i += 400) {
    const batch = db.batch()
    acts.docs.slice(i, i + 400).forEach((d) => batch.delete(d.ref ?? db.collection('task_activities').doc(d.id)))
    await batch.commit()
  }
  const ref = snap.ref ?? db.collection('tasks').doc(snap.id)
  if (typeof db.recursiveDelete === 'function') await db.recursiveDelete(ref)
  else await ref.delete()
}

// data: { propertyId }  ->  { ok, propertyId, boardId, due, created, updated, completed, reopened, unchanged }
export async function syncAircon(me, data) {
  if (!mayAircon(me)) throw new HttpError(403, 'Only Directors, Operations and Maintenance sync aircon services')
  const { db, FieldValue, Timestamp } = getServices()
  const propertyId = text(data.propertyId, 100)
  if (!ID.test(propertyId)) throw new HttpError(400, 'Send the PMS property ID')

  const pf = await readPmsDoc(`properties/${propertyId}`, me.idToken)
  if (!pf) throw new HttpError(404, 'No such property, or you cannot see it in the PMS')
  const propertyName = text(plain({ mapValue: { fields: pf } })?.name, 120) || propertyId
  const [units, records] = await Promise.all([
    queryPms('units', 'propertyId', propertyId, me.idToken),
    queryPms('airconServices', 'propertyId', propertyId, me.idToken),
  ])
  // newest service first; same day: the one recorded last first (as the PMS page)
  records.sort((a, b) => String(b.serviceDate ?? '').localeCompare(String(a.serviceDate ?? '')) || String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
  const byUnit = {}
  for (const r of records) if (typeof r.unitId === 'string' && DAY.test(r.serviceDate || '')) (byUnit[r.unitId] = byUnit[r.unitId] || []).push(r)
  const today = myToday()

  // this property's cards, by unit
  const cardSnap = await db.collection('tasks').where('airconPropertyId', '==', propertyId).get()
  // Cards from the first version (id with "_", could not be edited in the browser) are removed here and made again below
  const oldCards = cardSnap.docs.filter((d) => d.id.includes('_'))
  for (const d of oldCards) await removeCard(db, d)
  const cardsByUnit = {}
  for (const d of cardSnap.docs) {
    const u = d.data().airconUnitId
    if (u && !d.id.includes('_')) (cardsByUnit[u] = cardsByUnit[u] || []).push(d)
  }

  const out = { ok: true, propertyId, boardId: null, due: 0, created: 0, updated: 0, completed: 0, reopened: 0, recorded: 0, unchanged: 0 }
  const base = { propertyId, propertyName } // enough to update a card; the board is only looked up (or made) to add one
  let ctx = null
  const context = async () => {
    if (ctx) return ctx
    const ws = await airconWorkspace(db)
    const board = await boardFor(db, FieldValue, ws, propertyId, propertyName)
    ctx = { ...base, board, columns: await boardColumns(db, board.id), departmentId: await airconDepartment(db), workspaceId: ws.id }
    out.boardId = board.id
    return ctx
  }

  const recentFrom = new Date(Date.parse(today + 'T00:00:00Z') - RECENT_DAYS * 86400e3).toISOString().slice(0, 10)
  for (const u of units) {
    if (u.active === false || typeof u.unitCode !== 'string' || !u.unitCode.trim() || !ID.test(u.id)) continue
    const unit = { id: u.id, unitCode: text(u.unitCode, 40) }
    const list = unitAircons(u, byUnit[u.id] || [], today)
    const due = dueAircons(list)
    if (due.length) out.due++
    const dueDay = due.map((a) => a.next).sort()[0] || ''
    const cards = (cardsByUnit[u.id] || []).sort((a, b) => (msOf(b.data().createdAt) ?? 0) - (msOf(a.data().createdAt) ?? 0))
    const open = cards.find((d) => !d.data().completedAt)
    let result
    if (open) {
      // an open card follows the unit (its due date changes as aircons are serviced); never-serviced only: left as it is
      if (!due.length && !list.some(airconDone)) result = 'unchanged'
      else result = await updateCard(db, FieldValue, Timestamp, me, ctx || base, open, unit, list, dueDay || open.data().airconDue)
    } else if (due.length) {
      const same = cards.find((d) => d.id === cardId(u.id, dueDay))
      result = same
        ? await updateCard(db, FieldValue, Timestamp, me, await context(), same, unit, list, dueDay) // done before, not finished in the PMS
        : await createCard(db, FieldValue, Timestamp, me, await context(), unit, list, dueDay)
    } else {
      result = null
      // Nothing due: record a recent service, unless a card of this unit was already finished on or after that day
      const lastDay = list.map((a) => a.last).sort().pop() || ''
      const covered = cards.some((d) => msOf(d.data().completedAt) !== null && myToday(msOf(d.data().completedAt)) >= lastDay)
      if (lastDay >= recentFrom && !covered && !cards.some((d) => d.id === doneCardId(u.id, lastDay))) {
        result = await createDoneCard(db, FieldValue, Timestamp, me, await context(), unit, list, lastDay)
      }
    }
    if (result) out[result]++
  }
  return out
}
