// action 'tenantLead' of /api/pms-task: keeps one PMS tenant lead (offlineInquiries/LD-0001) and its card on the TMS board
// "Tenant Leads" (workspace "Business Development & Procurement") the same. PMS -> TMS here; a card moved in the TMS writes the lead's status back to the PMS (src/services/pmsTenantLeads.js). 21 Dec 2026, Khairul.
//
// The PMS calls it after every save of a lead. It sends only the lead number: the lead (and its name, in private/main)
// is read here from the PMS with the CALLER's token, so the PMS rules decide who may sync it.
//   - Card title = the person's name (the LD number when the name can't be read). Description = looking for, source and
//     status. No phone or email is ever copied.
//   - Assigned to = the Operations member the lead is assigned to (PMS uid = TMS uid).
//   - Column follows the lead's status (the board's columns ARE the statuses, see NAMES), but only when the PMS status CHANGED since the last sync (the card stores
//     pmsStatus), so a card someone moved by hand in the TMS stays where they put it until the PMS status changes.
//   - A lead deleted in the PMS removes its card.
import { createHash } from 'node:crypto'
import { addActivities } from './_lib/activity.js'
import { getServices, readPmsDoc, pmsDocGone, text, HttpError } from './_lib/pms.js'
import { ensureAssignees } from './_lib/assignees.js'
import { boardColumns, endPosition, commitOrConflict } from './_lib/board.js'
import { plain } from './_pms-issues.js'
import { OWNER_LEADS_WORKSPACE, isOwnerLeadsWorkspace, squashName } from './_lib/ownerLeadStatus.js'

export const TENANT_LEADS_BOARD = 'Tenant Leads'
export const TENANT_LEAD_LINK_TYPE = 'tenantLead'
const LEAD_ID = /^LD-\d{4,}$/
const UID = /^[A-Za-z0-9_-]{1,128}$/
export const tenantLeadTaskId = (id) => `tlead-${id}`
const STATUS_LABEL = { new: 'New', interested: 'Interested', considering: 'Considering', uninterested: 'Uninterested', booked: 'Booked' }
// The board's columns are the lead statuses (NEW, CONSIDERING, INTERESTED, UNINTERESTED, BOOKED), matched by name (spaces and
// capitals ignored). Without a name match: New / Considering / Interested use the first column that is not a done column,
// Uninterested and Booked the first done column (else the last column).
const NAMES = {
  new: ['new'], considering: ['considering'], interested: ['interested'], uninterested: ['uninterested', 'notinterested'],
  booked: ['booked'],
}
export function columnForLeadStatus(status, columns) {
  const live = columns.filter((c) => !c.archived)
  for (const n of NAMES[status] || []) { const c = live.find((x) => squashName(x.name) === n); if (c) return c }
  if (status === 'uninterested' || status === 'booked') return live.find((c) => c.isDone) || live[live.length - 1] || null
  return live.find((c) => !c.isDone) || live[0] || null
}

async function tenantLeadsBoard(db) {
  const ws = (await db.collection('workspaces').get()).docs.map((d) => ({ id: d.id, ...d.data() })).find(isOwnerLeadsWorkspace)
  if (!ws) throw new HttpError(409, `There is no "${OWNER_LEADS_WORKSPACE}" workspace in the task system`)
  const b = (await db.collection('boards').where('workspaceId', '==', ws.id).get()).docs.map((d) => ({ id: d.id, ...d.data() }))
    .find((x) => !x.archived && squashName(x.name) === squashName(TENANT_LEADS_BOARD))
  if (!b) throw new HttpError(409, `There is no "${TENANT_LEADS_BOARD}" board in the ${OWNER_LEADS_WORKSPACE} workspace`)
  return { id: b.id, name: b.name, workspaceId: ws.id }
}

async function assigneesFor(db, FieldValue, me, uids) {
  const ok = []
  for (const uid of uids) {
    try { await ensureAssignees(db, FieldValue, me, [uid]); ok.push(uid) } catch (e) { console.warn(`[pms-tenant-leads] assignee ${uid} left off:`, e.message) }
  }
  return ok
}
const sameList = (a, b) => a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|')

function leadFrom(id, fields, name) {
  const o = plain({ mapValue: { fields } }) || {}
  const s = (v, max) => text(typeof v === 'string' ? v : '', max)
  const uid = typeof o.assignedToUid === 'string' && UID.test(o.assignedToUid) ? o.assignedToUid : ''
  return {
    id, name: s(name, 120), lookingFor: s(o.lookingFor, 1500), source: s(o.source, 60),
    status: Object.keys(STATUS_LABEL).includes(o.status) ? o.status : 'new',
    assignedToUid: uid, assignedToName: s(o.assignedToName, 80),
    createdAt: typeof o.createdAt === 'string' ? o.createdAt : '', notes: notesOf(o.history),
  }
}
// 21 Dec 2026 (Khairul): the card's Start date = the day the lead came in (Malaysia time); the lead's notes are copied to the card as comments
const MYT_MS = 8 * 3600 * 1000
const startOf = (iso, Timestamp) => {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return null
  return Timestamp.fromDate(new Date(`${new Date(t + MYT_MS).toISOString().slice(0, 10)}T00:00:00+08:00`))
}
const msOf = (t) => t?.toMillis?.() ?? t?.toDate?.()?.getTime?.() ?? null
// A history entry is a note when the PMS saved it with kind 'note'; older entries are told apart by their wording, as the PMS page does
// (what the system did = assigned, status, message sent, logged; the free text after it is the note)
const SYS_START = /^((?:(?:Assigned to|Unassigned|Status:)[^.]*\.\s*)+)([\s\S]*)$/
const SYS_ONLY = /^(Logged|Assigned|Unassigned|Status:|Linked eZee|Updated tenant|Updated the customer|WhatsApp sent|Email sent|Phone call:|Moved the card|Booking)/
// One history entry as { sys, note }: sys = what the system did (shown in the PMS Activity list), note = what a person wrote
function splitEntry(h) {
  const t = String(h?.text ?? '').trim()
  if (!t) return {}
  if (h.kind === 'note') return { note: t }
  if (/^Logged/.test(t)) {
    const m = /^(Logged by .*? chat):/.exec(t) || /^(Logged the inquiry[^.]*)\./.exec(t)
    return { sys: m ? `${m[1]}.` : t }
  }
  const m = SYS_START.exec(t)
  if (m) return { sys: m[1].trim(), ...(m[2].trim() ? { note: m[2].trim() } : {}) }
  return SYS_ONLY.test(t) ? { sys: t } : { note: t }
}
// Notes and Activity lines as comments, oldest first: [{ at, by, text, activity }]
function notesOf(history) {
  const out = []
  for (const h of Array.isArray(history) ? history : []) {
    const at = typeof h?.at === 'string' ? h.at : '', by = text(h?.by, 80), e = splitEntry(h)
    if (e.sys) out.push({ at, by, text: text(e.sys, 1900), activity: true })
    if (e.note) out.push({ at, by, text: text(e.note, 1900), activity: false })
  }
  return out
}
const noteId = (n) => `pms-${n.activity ? 'a' : 'n'}-${createHash('sha1').update([n.at, n.by, n.text].join('|')).digest('hex').slice(0, 14)}`
// Each note is added once (id pms-n-<hash>); comments written in the TMS stay in the TMS. One way: PMS -> TMS.
async function syncNotes(db, Timestamp, FieldValue, taskId, notes) {
  if (!notes.length) return 0
  const col = db.collection(`tasks/${taskId}/comments`)
  const have = new Set((await col.get()).docs.map((d) => d.id))
  const add = notes.filter((n) => !have.has(noteId(n)))
  for (let i = 0; i < add.length; i += 400) {
    const batch = db.batch()
    for (const n of add.slice(i, i + 400)) {
      const when = n.at && !Number.isNaN(Date.parse(n.at)) ? Timestamp.fromDate(new Date(n.at)) : FieldValue.serverTimestamp()
      batch.set(col.doc(noteId(n)), { text: n.text, userId: '', userName: `${n.by || 'PMS user'} (PMS)`, createdAt: when, pmsNote: !n.activity, pmsActivity: !!n.activity })
    }
    await batch.commit()
  }
  return add.length
}
const descriptionOf = (l) => [
  l.lookingFor, '',
  `Source: ${l.source || '-'}`, `Status: ${STATUS_LABEL[l.status]}`,
  l.assignedToName ? `Assigned to: ${l.assignedToName}` : '', `PMS: Tenant Leads, ${l.id}`,
].filter((x, i) => x !== '' || i === 1).join('\n').slice(0, 5000)

// data: { id: 'LD-0111' } -> { ok, taskId, column, created | updated | unchanged | deleted }
export async function syncTenantLead(me, data) {
  const { db, FieldValue, Timestamp } = getServices()
  const id = text(data.id, 20)
  if (!LEAD_ID.test(id)) throw new HttpError(400, 'Send the lead number, e.g. LD-0111')
  const ref = db.collection('tasks').doc(tenantLeadTaskId(id))
  const snap = await ref.get()
  const fields = await readPmsDoc(`offlineInquiries/${id}`, me.idToken)
  if (!fields) {
    // deleted in the PMS: the card goes. Only on a real "not found".
    if (snap.exists && (await pmsDocGone(`offlineInquiries/${id}`, me.idToken))) {
      await ref.delete()
      return { ok: true, taskId: null, deleted: true }
    }
    throw new HttpError(404, `No lead ${id}, or you cannot see it in the PMS`)
  }
  const priv = await readPmsDoc(`offlineInquiries/${id}/private/main`, me.idToken)   // name only is used
  const lead = leadFrom(id, fields, priv?.contactName?.stringValue || '')
  const title = lead.name || id
  const people = await assigneesFor(db, FieldValue, me, lead.assignedToUid ? [lead.assignedToUid] : [])
  const now = FieldValue.serverTimestamp()

  if (!snap.exists) {
    const board = await tenantLeadsBoard(db)
    const columns = await boardColumns(db, board.id)
    const column = columnForLeadStatus(lead.status, columns)
    if (!column) throw new HttpError(409, `The board "${board.name}" has no columns yet`)
    const batch = db.batch()
    batch.create(ref, {
      projectId: 'general', boardId: board.id, workspaceId: board.workspaceId,
      columnId: column.id, status: column.name.toUpperCase(), position: await endPosition(db, column.id),
      title, description: descriptionOf(lead), category: '', departmentId: 'operation', priority: 'medium',
      assignedTo: people, subtasks: [], labels: ['PMS', id], attachments: [],
      startDate: startOf(lead.createdAt, Timestamp), dueDate: null, estimatedHours: null, completedAt: column.isDone ? now : null,
      pmsLink: { type: TENANT_LEAD_LINK_TYPE, id }, pmsKey: `${TENANT_LEAD_LINK_TYPE}:${id}`, pmsStatus: lead.status, source: 'pms',
      createdBy: me.uid, createdByName: me.name, createdAt: now, updatedAt: now, activitySeq: 1,
    })
    addActivities(db, FieldValue, batch, ref.id, 0, me, [['created', `${title} (PMS tenant lead ${id})`]])
    try { await batch.commit() } catch (e) {
      if (e?.code === 6 || e?.code === 'already-exists') return syncTenantLead(me, { id })
      throw e
    }
    const notesAdded = await syncNotes(db, Timestamp, FieldValue, ref.id, lead.notes)
    return { ok: true, taskId: ref.id, created: true, column: column.name, ...(notesAdded ? { notesAdded } : {}) }
  }

  const t = snap.data()
  const changes = {}
  const logs = []
  if (title !== t.title) { changes.title = title; logs.push(['updated', `title synced from ${id} in the PMS`]) }
  const desc = descriptionOf(lead)
  if (desc !== (t.description ?? '')) { changes.description = desc; logs.push(['updated', `description synced from ${id} in the PMS`]) }
  if (!sameList(people, t.assignedTo || [])) { changes.assignedTo = people; logs.push(['updated', `Assigned to synced from ${id} in the PMS`]) }
  const start = startOf(lead.createdAt, Timestamp)
  if (start && msOf(start) !== msOf(t.startDate)) { changes.startDate = start; logs.push(['updated', `start date synced from ${id} in the PMS (the day it came in)`]) }
  let column = null
  if (lead.status !== t.pmsStatus) {
    const columns = await boardColumns(db, t.boardId)
    const target = columnForLeadStatus(lead.status, columns)
    changes.pmsStatus = lead.status
    if (target && target.id !== t.columnId) {
      column = target
      Object.assign(changes, { columnId: target.id, status: target.name.toUpperCase(), position: await endPosition(db, target.id), completedAt: target.isDone ? now : null })
      logs.push(['moved', `to ${target.name} (${id} is ${STATUS_LABEL[lead.status]} in the PMS)`])
    }
  }
  const notesAdded = await syncNotes(db, Timestamp, FieldValue, snap.id, lead.notes)
  if (!Object.keys(changes).length) return { ok: true, taskId: snap.id, ...(notesAdded ? { updated: true, notesAdded } : { unchanged: true }) }
  const batch = db.batch()
  const activitySeq = logs.length ? addActivities(db, FieldValue, batch, snap.id, t.activitySeq, me, logs) : t.activitySeq
  batch.update(ref, { ...changes, ...(activitySeq ? { activitySeq } : {}), updatedAt: now }, snap.updateTime ? { lastUpdateTime: snap.updateTime } : undefined)
  await commitOrConflict(batch)
  return { ok: true, taskId: snap.id, updated: true, column: column?.name ?? null, ...(notesAdded ? { notesAdded } : {}) }
}
