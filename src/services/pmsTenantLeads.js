// Tenant Leads: the TMS side of the PMS Tenant Leads link (21 Dec 2026, Khairul).
//
// PMS -> TMS: the PMS calls /api/pms-task { action: 'tenantLead' } (api/_pms-tenant-leads.js) after each save of a lead.
// TMS -> PMS: a card linked to a PMS lead (task.pmsLink = { type: 'tenantLead', id: 'LD-0111' }) that is moved to another
// column writes the column's status (NEW, CONSIDERING, INTERESTED, UNINTERESTED) to the lead FIRST, as the signed-in person
// (their PMS sign-in, kept by this browser since login). The PMS rules decide who may (Directors, Finance, and Operations
// for leads assigned to them). If the PMS refuses, the card is not moved either. Only the status and the lead's history
// are written. BOOKED is set only in the PMS (Create booking links the booking), so a card can't be moved into or out of BOOKED from here.
import { pmsAuth, pmsDb } from '@/firebase/config'
import { doc, getDoc, updateDoc, arrayUnion, serverTimestamp } from '@/firebase/sdk'
import { displayOf } from '@/utils/constants'

export const TENANT_LEAD_LINK_TYPE = 'tenantLead'
export const isTenantLeadCard = (t) => t?.pmsLink?.type === TENANT_LEAD_LINK_TYPE && /^LD-\d{4,}$/.test(t.pmsLink.id ?? '')
const squash = (s) => String(s ?? '').replace(/\s+/g, '').toLowerCase()
const STATUS_OF_NAME = { new: 'new', considering: 'considering', interested: 'interested', uninterested: 'uninterested', notinterested: 'uninterested', booked: 'booked' }
export const tenantStatusOfColumn = (c) => (c ? STATUS_OF_NAME[squash(c.name)] ?? null : null)
const LABEL = { new: 'New', considering: 'Considering', interested: 'Interested', uninterested: 'Uninterested', booked: 'Booked' }

const pad = (n) => String(n).padStart(2, '0')
const nowIso = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
function plainError(e, id) {
  if (e?.code === 'permission-denied') return new Error(`The PMS did not allow this change to ${id}: only Directors, Finance and the Operations member it is assigned to can change a lead's status`)
  if (e?.code === 'unavailable') return new Error('The PMS could not be reached. Check the connection and try again')
  return e instanceof Error ? e : new Error(String(e))
}

// The card moves to `column`: the lead's status follows. Throws (card not moved) when the PMS refuses.
export async function pushTenantLeadToPms(task, column, profile) {
  if (!isTenantLeadCard(task)) return
  const want = tenantStatusOfColumn(column)
  if (!want) return // a column that is not a status: nothing to write
  const id = task.pmsLink.id
  if (!pmsAuth.currentUser) throw new Error('Your PMS sign-in has ended. Sign out and sign in again.')
  const ref = doc(pmsDb, 'offlineInquiries', id)
  let cur
  try {
    const snap = await getDoc(ref)
    if (!snap.exists()) throw new Error(`${id} no longer exists in the PMS`)
    cur = snap.data()
  } catch (e) { throw plainError(e, id) }
  if (cur.status === want) return
  if (cur.status === 'booked') throw new Error(`${id} is booked in the PMS, so its status can't be changed from the task system`)
  if (want === 'booked') throw new Error(`${id} becomes Booked in the PMS (Create booking on the lead), not by moving the card`)
  const by = profile?.name || displayOf(profile)
  const entry = { at: nowIso(), by, text: `Moved the card to ${column.name} in the task system, so the lead is ${LABEL[want]}.` }
  try {
    await updateDoc(ref, { status: want, history: arrayUnion(entry), updatedAt: serverTimestamp() })
  } catch (e) { throw plainError(e, id) }
}
