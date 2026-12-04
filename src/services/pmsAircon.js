// Aircon Services: the TMS side of the PMS Aircon Service link (docs/PMS_LINK.md, "Aircon services").
//
// PMS -> TMS: the PMS page calls /api/pms-task { action: 'aircon' } (api/_pms-aircon.js) and the cards follow the PMS.
// TMS -> PMS (3 Dec 2026, Khairul): a change to an aircon card's CHECKLIST is written to the PMS FIRST, as the signed-in
// person (their PMS sign-in, kept by this browser since login). Only when the PMS accepts is the card saved. So:
//   - ticking aircons       -> one new PMS service record for the unit, dated today, with the ticked aircons and this person
//                              as the staff (note "From the task system")
//   - adding an item        -> a new aircon with that name on the PMS unit (as "Edit aircons" there); ticked at the same
//                              time, it is in the new service record too
//   - renaming an item      -> renames that aircon on the unit
//   - unticking a serviced aircon, or removing an item: refused (a service record is removed in the PMS, by a Director;
//                              aircons are not removed from here)
// The PMS rules decide who may (Directors, Operations, Maintenance; their own properties).
// Checklist item ids are "ac-<PMS aircon id>" (api/_pms-aircon.js), so each item is one aircon.
import { pmsAuth, pmsDb } from '@/firebase/config'
import { collection, doc, getDoc, addDoc, updateDoc, serverTimestamp } from '@/firebase/sdk'
import { displayOf } from '@/utils/constants'

export const AIRCON_LINK_TYPE = 'aircon'
export const isAirconCard = (t) => t?.pmsLink?.type === AIRCON_LINK_TYPE && typeof t.airconUnitId === 'string' && !!t.airconUnitId
const AC = 'ac-'
const isAcItem = (s) => typeof s?.id === 'string' && s.id.startsWith(AC)
const MAX_AIRCONS = 20, NAME_MAX = 40 // as the PMS (src/lib/aircon.js there) and its rules

// Today in Malaysia, 'YYYY-MM-DD' (the PMS service date)
const myToday = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
const newAirconId = () => 'k' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) // as the PMS page
// The unit's aircons as the PMS shows them (placeholders a1..an when not named yet)
function airconsOf(u) {
  if (Array.isArray(u?.airconList) && u.airconList.length) return u.airconList.map((a) => ({ id: a.id, name: a.name || 'Aircon', ...(a.added ? { added: a.added } : {}) }))
  const n = Number(u?.aircons) > 0 ? Math.floor(Number(u.aircons)) : 0
  if (!n) return [{ id: 'a1', name: 'Aircon' }]
  return Array.from({ length: n }, (_, i) => ({ id: 'a' + (i + 1), name: 'Aircon ' + (i + 1) }))
}
function plainError(e) {
  if (e?.code === 'permission-denied') return new Error('The PMS did not allow this: only Directors, Operations and Maintenance can record aircon services, for their own properties')
  if (e?.code === 'unavailable') return new Error('The PMS could not be reached. Check the connection and try again')
  return e instanceof Error ? e : new Error(String(e))
}

// Checks a checklist change on an aircon card before anything is written. Returns an error message, or ''.
// before/after: the card's subtasks before and after the edit.
export function airconChecklistProblem(before = [], after = []) {
  const now = new Map(after.map((s) => [s.id, s]))
  const gone = before.filter((s) => isAcItem(s) && !now.has(s.id))
  if (gone.length) return `Aircons can't be removed from the task system (${gone.map((s) => s.title).join(', ')}). Remove them on the PMS Aircon Service page.`
  const unticked = before.filter((s) => isAcItem(s) && s.done && now.get(s.id) && !now.get(s.id).done)
  if (unticked.length) return `${unticked.map((s) => s.title).join(', ')} already has a service in the PMS. To undo it, a Director deletes that service record in the PMS.`
  const names = new Set()
  for (const s of after) {
    const n = String(s.title ?? '').trim()
    if (!n) return 'Give every aircon a name.'
    if (n.length > NAME_MAX) return `Keep aircon names to ${NAME_MAX} characters ("${n.slice(0, 20)}…").`
    if (names.has(n.toLowerCase())) return `"${n}" is used twice on this unit.`
    names.add(n.toLowerCase())
  }
  if (after.length > MAX_AIRCONS) return `A unit can have up to ${MAX_AIRCONS} aircons.`
  return ''
}

// TMS -> PMS: an aircon card's checklist was edited. Writes the PMS first; throws (nothing saved) when the PMS refuses.
// Returns the checklist to save on the card (new items get their PMS aircon id), or null when nothing went to the PMS.
export async function pushAirconToPms(task, after, profile) {
  if (!isAirconCard(task)) return null
  const before = task.subtasks ?? []
  const problem = airconChecklistProblem(before, after)
  if (problem) throw new Error(problem)
  if (!pmsAuth.currentUser) throw new Error('Your PMS sign-in has ended. Sign out and sign in again.')

  const unitRef = doc(pmsDb, 'units', task.airconUnitId)
  let unit
  try {
    const snap = await getDoc(unitRef)
    if (!snap.exists()) throw new Error('This unit no longer exists in the PMS')
    unit = snap.data()
  } catch (e) { throw plainError(e) }

  // new items get a PMS aircon id; renamed ones keep theirs
  const today = myToday()
  const mapped = after.map((s) => (isAcItem(s) ? { ...s, title: s.title.trim() } : { ...s, id: AC + newAirconId(), title: s.title.trim(), added: true }))
  const list = airconsOf(unit)
  let listChanged = false
  const nextList = list.map((a) => {
    const item = mapped.find((s) => s.id === AC + a.id)
    if (item && item.title !== a.name) { listChanged = true; return { ...a, name: item.title } }
    return a
  })
  for (const s of mapped.filter((x) => x.added)) { listChanged = true; nextList.push({ id: s.id.slice(AC.length), name: s.title, added: today }) }
  if (nextList.length > MAX_AIRCONS) throw new Error(`A unit can have up to ${MAX_AIRCONS} aircons.`)

  // ticked now and not before (new items ticked at once count too)
  const was = new Map(before.map((s) => [s.id, !!s.done]))
  const ticked = mapped.filter((s) => s.done && !was.get(s.id))

  if (!listChanged && !ticked.length) return mapped.map(({ added, ...s }) => s)
  const uid = pmsAuth.currentUser.uid
  const name = String(profile?.name || displayOf(profile) || 'Staff').slice(0, 80)
  try {
    // 1) the unit's aircons (only these fields, as the PMS rules allow)
    if (listChanged) {
      const clean = nextList.map((a) => ({ id: a.id, name: a.name, ...(a.added ? { added: a.added } : {}) }))
      await updateDoc(unitRef, { airconList: clean, aircons: clean.length, airconsAt: serverTimestamp(), airconsBy: uid, airconsByName: name })
    }
    // 2) one service record for what was ticked
    if (ticked.length) {
      const prop = await getDoc(doc(pmsDb, 'properties', unit.propertyId)).then((s) => (s.exists() ? s.data() : {})).catch(() => ({}))
      await addDoc(collection(pmsDb, 'airconServices'), {
        propertyId: unit.propertyId, propertyName: String(prop.name ?? '').slice(0, 120), unitId: task.airconUnitId, unitCode: String(unit.unitCode ?? '').slice(0, 60),
        serviceDate: today, staffUids: [uid], staff: [{ uid, name }],
        airconIds: ticked.map((s) => s.id.slice(AC.length)), airconNames: ticked.map((s) => s.title.slice(0, 40)),
        notes: 'From the task system',
        createdBy: uid, createdByName: name, createdAt: serverTimestamp(), updatedBy: uid, updatedByName: name, updatedAt: serverTimestamp(),
      })
    }
  } catch (e) { throw plainError(e) }
  return mapped.map(({ added, ...s }) => s)
}

// Asks the TMS server to bring the property's aircon cards in step with the PMS (it reads the PMS itself)
export async function syncAircon(propertyId) {
  if (!pmsAuth.currentUser || !propertyId) return null
  const token = await pmsAuth.currentUser.getIdToken()
  const r = await fetch('/api/pms-task', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'aircon', data: { propertyId } }),
  })
  const body = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(body.error || `The task system server answered ${r.status}`)
  return body
}
