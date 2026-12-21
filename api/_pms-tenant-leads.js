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
  }
}
const descriptionOf = (l) => [
  l.lookingFor, '',
  `Source: ${l.source || '-'}`, `Status: ${STATUS_LABEL[l.status]}`,
  l.assignedToName ? `Assigned to: ${l.assignedToName}` : '', `PMS: Tenant Leads, ${l.id}`,
].filter((x, i) => x !== '' || i === 1).join('\n').slice(0, 5000)

// data: { id: 'LD-0111' } -> { ok, taskId, column, created | updated | unchanged | deleted }
export async function syncTenantLead(me, data) {
  const { db, FieldValue } = getServices()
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
      startDate: null, dueDate: null, estimatedHours: null, completedAt: column.isDone ? now : null,
      pmsLink: { type: TENANT_LEAD_LINK_TYPE, id }, pmsKey: `${TENANT_LEAD_LINK_TYPE}:${id}`, pmsStatus: lead.status, source: 'pms',
      createdBy: me.uid, createdByName: me.name, createdAt: now, updatedAt: now, activitySeq: 1,
    })
    addActivities(db, FieldValue, batch, ref.id, 0, me, [['created', `${title} (PMS tenant lead ${id})`]])
    try { await batch.commit() } catch (e) {
      if (e?.code === 6 || e?.code === 'already-exists') return syncTenantLead(me, { id })
      throw e
    }
    return { ok: true, taskId: ref.id, created: true, column: column.name }
  }

  const t = snap.data()
  const changes = {}
  const logs = []
  if (title !== t.title) { changes.title = title; logs.push(['updated', `title synced from ${id} in the PMS`]) }
  const desc = descriptionOf(lead)
  if (desc !== (t.description ?? '')) { changes.description = desc; logs.push(['updated', `description synced from ${id} in the PMS`]) }
  if (!sameList(people, t.assignedTo || [])) { changes.assignedTo = people; logs.push(['updated', `Assigned to synced from ${id} in the PMS`]) }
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
  if (!Object.keys(changes).length) return { ok: true, taskId: snap.id, unchanged: true }
  const batch = db.batch()
  const activitySeq = logs.length ? addActivities(db, FieldValue, batch, snap.id, t.activitySeq, me, logs) : t.activitySeq
  batch.update(ref, { ...changes, ...(activitySeq ? { activitySeq } : {}), updatedAt: now }, snap.updateTime ? { lastUpdateTime: snap.updateTime } : undefined)
  await commitOrConflict(batch)
  return { ok: true, taskId: snap.id, updated: true, column: column?.name ?? null }
}
