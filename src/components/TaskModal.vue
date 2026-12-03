<script setup>
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { X, Plus, Trash2, Bold, List, ListOrdered, ArrowLeft, Pencil } from 'lucide-vue-next'
import { PRIORITIES, pickableDepartments, deptName, displayOf } from '@/utils/constants'
import { toInput, fromInput } from '@/utils/dates'
import ConfirmDialog from './ConfirmDialog.vue'
import { useUiStore } from '@/stores/ui'
import TaskAttachments from './TaskAttachments.vue'
import TaskDeps from './TaskDeps.vue'
import RichText from './RichText.vue'
import { toggleBold, toggleList, continueList } from '@/utils/richText'
import DescriptionLinks from './DescriptionLinks.vue'
import TaskComments from './TaskComments.vue'
import TaskActivity from './TaskActivity.vue'
import TaskMove from './TaskMove.vue'
import PmsTicketFields from './PmsTicketFields.vue'
import { isIssueTask } from '@/utils/issueStatus'

const props = defineProps({
  task: Object, // null = creating
  columns: Array,
  users: Object,
  defaultColumnId: String,
  defaultDepartment: String,
  canDelete: Boolean,
  readonly: Boolean, // viewers can look but not change
  canModerate: Boolean, // may delete other people's comments
  liveTask: Object, // the task as it is now (the panel's own copy is from when it was opened)
  boardLabel: { type: String, default: '' }, // "Workspace › Board", for a task that belongs to another board than the one shown
  // creating a task on the Main Board: choose the workspace board it goes to (empty = it goes to the board being shown)
  destinations: { type: Array, default: () => [] },
  currentBoardId: String,
  loadColumns: Function, // (boardId) -> columns of that board
  // (boardId) -> the board when it is a Maintenance board (a new task there is a PMS ticket), else null
  ticketBoardFor: { type: Function, default: () => null },
  profile: Object, // the signed-in person (for the PMS ticket fields)
  defaultDue: { type: String, default: '' }, // "YYYY-MM-DD": a new task made from a Calendar day starts with that deadline
  // 24 Nov 2026: create / save / delete / move are taken as functions (still written @create, @save… by the parent)
  // so the panel can wait for them and show "Saving…" with a spinner until the write has finished
  onCreate: Function,
  onSave: Function,
  onDelete: Function,
  onMove: Function,
})
const emit = defineEmits(['close'])

// What the panel is busy doing: '' | 'save' | 'delete' | 'move'. While busy the form is locked, the buttons can't
// be pressed twice and the panel can't be closed (the write is still going).
const busy = ref('')
const uiBar = useUiStore() // the loading bar at the top moves while the panel saves, deletes or moves
async function runBusy(kind, fn, ...args) {
  if (busy.value || !fn) return
  busy.value = kind
  try { await uiBar.track(() => fn(...args)) } catch (e) { console.error(e) } finally { busy.value = '' } // on success the parent closes the panel; on failure it stays open
}
const saveLabel = computed(() => {
  if (busy.value === 'save') return t ? 'Saving…' : ticketBoard.value ? 'Raising ticket…' : 'Creating…'
  return t ? 'Save changes' : ticketBoard.value ? 'Raise ticket' : 'Create task'
})

const t = props.task
const form = ref({
  title: t?.title ?? '',
  description: t?.description ?? '',
  category: t?.category ?? '',
  departmentId: t?.departmentId ?? props.defaultDepartment,
  priority: t?.priority ?? 'medium',
  columnId: t?.columnId ?? props.defaultColumnId,
  assignedTo: [...(t?.assignedTo ?? [])],
  startDate: toInput(t?.startDate),
  dueDate: t ? toInput(t.dueDate) : props.defaultDue,
  estimatedHours: t?.estimatedHours ?? '',
  labels: (t?.labels ?? []).join(', '),
  subtasks: (t?.subtasks ?? []).map((s) => ({ ...s })),
})
const newSub = ref('')
const confirmDelete = ref(false)
// A PMS ticket's card: deleting it deletes the ticket in the PMS too (marked deleted with a reason), which only
// PMS Directors may do, so only they see Delete on it
const ticketCard = computed(() => !!t && isIssueTask(t))
// An aircon card (PMS Aircon Service): its aircon items can't be removed here, only in the PMS (3 Dec 2026, Khairul)
const lockedSub = (s) => t?.pmsLink?.type === 'aircon' && String(s.id).startsWith('ac-')
const mayDelete = computed(() => props.canDelete && (!ticketCard.value || ['director', 'branchDirector'].includes(props.profile?.pmsRole)))
const editingDesc = ref(false)
const descBox = ref(null)
function startEditDesc() {
  if (props.readonly) return
  editingDesc.value = true
  nextTick(() => descBox.value?.focus())
}
// Point form and bold (utils/richText.js): the toolbar buttons and keys change the text and keep the selection
function editDesc(fn) {
  const el = descBox.value
  if (!el) return
  const r = fn(form.value.description, el.selectionStart, el.selectionEnd)
  form.value.description = r.value
  nextTick(() => { el.focus(); el.setSelectionRange(r.start, r.end) })
}
const boldDesc = () => editDesc(toggleBold)
const listDesc = (kind) => editDesc((v, s, e) => toggleList(v, s, e, kind))
function onDescKey(e) {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') { e.preventDefault(); boldDesc(); return }
  // Enter on a point starts the next point; Enter on an empty point ends the list
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.target.selectionStart === e.target.selectionEnd) {
    const r = continueList(form.value.description, e.target.selectionStart)
    if (r) { e.preventDefault(); form.value.description = r.value; nextTick(() => e.target.setSelectionRange(r.start, r.end)) }
  }
}
const error = ref('')

// New task on the Main Board: which workspace board does it go to, and which status does that board offer?
const pickDestination = !t && props.destinations.length > 0
const destValue = ref(pickDestination ? (props.destinations.find((d) => d.boardId === props.currentBoardId) ?? props.destinations[0]).value : props.currentBoardId)
const destGroups = computed(() => [...new Set(props.destinations.map((d) => d.group))])
const statusColumns = ref(props.columns ?? [])
watch(destValue, async (v) => {
  if (!pickDestination) return
  const cols = (await props.loadColumns(v)).filter((c) => !c.archived)
  statusColumns.value = cols
  form.value.columnId = cols[0]?.id ?? ''
})
if (pickDestination) props.loadColumns(destValue.value).then((cols) => {
  const wasClean = !dirty.value
  statusColumns.value = cols.filter((c) => !c.archived)
  form.value.columnId = statusColumns.value[0]?.id ?? ''
  if (wasClean) baseline.value = snapshot() // the app filled in the status, not the person: still nothing to lose
})

// A new task on a Maintenance board is raised as a PMS ticket: the PMS "Raise a ticket" fields are shown too
const ticketBoard = computed(() => (t ? null : props.ticketBoardFor(destValue.value)))
const ticket = ref({ type: '', unit: null, unitText: '', tags: [], links: [], choices: null, ready: false })
function ticketError() {
  const k = ticket.value
  if (!k.ready) return 'The PMS ticket details have not loaded. Close the form and try again.'
  if (!k.unit && !k.unitText.trim()) return 'Choose the unit.'
  if (!form.value.description.trim()) return 'Describe what happened.'
  if (!k.tags.length) return 'Tag at least one role to handle it.'
  return ''
}

// ---- 20 Nov 2026: "Leave without saving?" ----
// A copy of everything the person can change is taken when the panel opens. Closing the panel (clicking outside,
// X, Cancel or Esc) with anything different asks first; with nothing changed it closes straight away.
// Save / Create never ask, and view-only people never see it.
function snapshot() {
  const k = ticket.value
  return JSON.stringify({
    form: form.value,
    newSub: newSub.value.trim(),
    dest: destValue.value,
    ticket: ticketBoard.value ? { unit: k.unit, unitText: k.unitText, tags: k.tags, links: k.links } : null,
  })
}
const baseline = ref(snapshot())
const dirty = computed(() => !props.readonly && snapshot() !== baseline.value)
const confirmLeave = ref(false)

function requestClose() {
  if (busy.value || confirmLeave.value || confirmDelete.value) return
  if (dirty.value) confirmLeave.value = true
  else emit('close')
}
function leaveWithoutSaving() {
  confirmLeave.value = false
  emit('close')
}

// Close on the backdrop only when the click started AND ended on it, so selecting text in the panel and letting go
// of the mouse outside it does not count as "clicking outside"
let downOnBackdrop = false
const onBackdropDown = (e) => { downOnBackdrop = e.target === e.currentTarget }
function onBackdropClick(e) {
  if (downOnBackdrop && e.target === e.currentTarget) requestClose()
  downOnBackdrop = false
}

// Esc: closes an open question first (= keep editing), otherwise tries to close the panel
function onKey(e) {
  if (e.key !== 'Escape' || busy.value) return
  if (editingSub.value) editingSub.value = '' // Esc while editing a checklist item only stops the editing
  else if (confirmLeave.value) confirmLeave.value = false
  else if (confirmDelete.value) confirmDelete.value = false
  else requestClose()
}
// Refreshing or closing the browser tab with unsaved changes: the browser's own "Leave site?" question
function onBeforeUnload(e) {
  if (!dirty.value) return
  e.preventDefault()
  e.returnValue = ''
}
onMounted(() => { document.addEventListener('keydown', onKey); window.addEventListener('beforeunload', onBeforeUnload) })
onUnmounted(() => { document.removeEventListener('keydown', onKey); window.removeEventListener('beforeunload', onBeforeUnload) })

const userList = computed(() => Object.values(props.users).sort((a, b) => a.name.localeCompare(b.name)))
const done = computed(() => form.value.subtasks.filter((s) => s.done).length)
const progress = computed(() => (form.value.subtasks.length ? Math.round((done.value / form.value.subtasks.length) * 100) : 0))

// ----- editing a checklist item (26 Nov 2026): click its text or the pencil, change it, Enter (or click away) to keep,
// Esc to undo. Like every other field it is saved with "Save changes".
const editingSub = ref('') // the id of the item being edited
const subDraft = ref('')
function editSub(s) {
  if (props.readonly) return
  editingSub.value = s.id
  subDraft.value = s.title
  nextTick(() => { const el = document.getElementById(`sub-edit-${s.id}`); el?.focus(); el?.select() })
}
function keepSub(s) {
  if (editingSub.value !== s.id) return
  const title = subDraft.value.trim()
  if (title) s.title = title // an emptied item keeps its old text; use the bin to remove it
  editingSub.value = ''
}
function cancelSub() { editingSub.value = '' }

function addSub() {
  const title = newSub.value.trim()
  if (!title) return
  form.value.subtasks.push({ id: crypto.randomUUID(), title, done: false })
  newSub.value = ''
}

// Everything the form saves, in Firestore shape
function payload() {
  const f = form.value
  return {
    title: f.title.trim(),
    description: f.description.trim(),
    category: f.category.trim(),
    departmentId: f.departmentId,
    priority: f.priority,
    assignedTo: f.assignedTo,
    startDate: fromInput(f.startDate),
    dueDate: fromInput(f.dueDate),
    estimatedHours: f.estimatedHours === '' ? null : Number(f.estimatedHours),
    labels: f.labels.split(',').map((l) => l.trim()).filter(Boolean),
    subtasks: f.subtasks,
  }
}

function submit() {
  if (busy.value) return
  if (!form.value.title.trim()) { error.value = ticketBoard.value ? 'Give the ticket a title.' : 'Give the task a title.'; return }
  if (ticketBoard.value && (error.value = ticketError())) return
  error.value = ''
  const data = payload()
  if (!t) {
    const k = ticket.value
    runBusy('save', props.onCreate, data, form.value.columnId, destValue.value, ticketBoard.value ? { type: k.type, unit: k.unit, unitText: k.unitText, tags: [...k.tags], links: [...k.links], choices: k.choices } : null)
    return
  }

  // Edit: send only what changed, and describe each change for the activity log.
  const changes = {}
  const notes = []
  for (const [key, value] of Object.entries(data)) {
    const before = t[key]
    const same = JSON.stringify(key.endsWith('Date') ? toInput(before) : before ?? '') ===
                 JSON.stringify(key.endsWith('Date') ? toInput(value) : value ?? '')
    if (!same) { changes[key] = value; notes.push(`changed ${key.replace(/([A-Z])/g, ' $1').toLowerCase()}`) }
  }
  if (form.value.columnId !== t.columnId) changes.columnId = form.value.columnId
  if (!Object.keys(changes).length) { emit('close'); return }
  runBusy('save', props.onSave, changes, notes)
}
const doDelete = (reason) => runBusy('delete', props.onDelete, ...(reason === undefined ? [] : [reason]))
const doMove = (d, c) => runBusy('move', props.onMove, d, c)
</script>

<template>
  <div class="fixed inset-0 z-50 flex justify-end bg-black/40" @mousedown="onBackdropDown" @click="onBackdropClick">
    <form class="task-panel flex h-[100dvh] w-full max-w-xl flex-col bg-surface shadow-2xl" @submit.prevent="submit">
      <header class="flex items-center gap-1 border-b border-line px-2 py-2 sm:justify-between sm:px-5 sm:py-3">
        <!-- phone: a back arrow on the left, like other phone apps (25 Nov 2026) -->
        <button type="button" class="grid h-11 w-11 place-items-center rounded-lg text-ink hover:bg-bg disabled:opacity-50 sm:hidden" aria-label="Back" :disabled="!!busy" @click="requestClose"><ArrowLeft class="h-[22px] w-[22px]" /></button>
        <h2 class="flex-1 text-base font-extrabold sm:flex-none">{{ t ? 'Task details' : 'New task' }}</h2>
        <button type="button" class="hidden rounded p-1 text-muted hover:bg-bg disabled:opacity-50 sm:block" aria-label="Close" :disabled="!!busy" @click="requestClose"><X class="h-5 w-5" /></button>
      </header>

      <fieldset :disabled="readonly || !!busy" :aria-busy="!!busy || null" class="min-w-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5">
        <div>
          <label class="label" for="t-title">Title</label>
          <input id="t-title" v-model="form.title" class="input text-base font-bold" maxlength="200" :placeholder="ticketBoard ? 'e.g. Aircond leaking in master bedroom' : 'e.g. Prepare Unit A101 for new tenant'" autofocus />
          <p v-if="error" class="mt-1 text-xs font-semibold text-red-600" role="alert">{{ error }}</p>
          <p v-if="boardLabel" class="mt-1 text-[11px] font-bold text-muted">On {{ boardLabel }}</p>
        </div>
        <div v-if="pickDestination">
          <label class="label" for="t-dest">Workspace and board</label>
          <select id="t-dest" v-model="destValue" class="input">
            <optgroup v-for="g in destGroups" :key="g" :label="g"><option v-for="d in destinations.filter((x) => x.group === g)" :key="d.value" :value="d.value">{{ d.boardName ?? d.label }}</option></optgroup>
          </select>
          <p class="mt-1 text-[11px] text-muted">Only boards you may add tasks to are listed. The task appears on that board and on the Main Board.</p>
        </div>
        <PmsTicketFields v-if="ticketBoard" v-model="ticket" :board="ticketBoard" :profile="profile" part="top" />
        <div>
          <label class="label" for="t-desc">{{ ticketBoard ? 'What happened' : 'Description' }}<span v-if="ticketBoard" class="text-red-600"> *</span></label>
          <!-- with text in it, the description is shown with its points, bold words and clickable links; click it to edit it -->
          <div v-if="form.description.trim() && !editingDesc" class="input min-h-[4.5rem] text-sm" :class="readonly ? 'cursor-default' : 'cursor-text'" :tabindex="readonly ? -1 : 0" :role="readonly ? undefined : 'button'" :aria-label="readonly ? undefined : 'Edit the description'"
            @click="startEditDesc" @keydown.enter.self.prevent="startEditDesc"><RichText :text="form.description" /></div>
          <div v-else-if="!readonly">
            <!-- 17 Nov 2026: focusing the box counts as editing, so typing the first letter into an empty description no
                 longer swaps the box for the formatted view (which closed it after one letter) -->
            <!-- the buttons keep the focus in the text (mousedown.prevent), so editing goes on -->
            <div class="mb-1 flex items-center gap-1" role="toolbar" aria-label="Format the description">
              <button type="button" class="rounded-md p-1.5 text-muted hover:bg-accent-soft hover:text-accent" title="Bold (Ctrl+B)" aria-label="Bold" @mousedown.prevent @click="boldDesc"><Bold class="h-4 w-4" /></button>
              <button type="button" class="rounded-md p-1.5 text-muted hover:bg-accent-soft hover:text-accent" title="Bullet points" aria-label="Bullet points" @mousedown.prevent @click="listDesc('bullet')"><List class="h-4 w-4" /></button>
              <button type="button" class="rounded-md p-1.5 text-muted hover:bg-accent-soft hover:text-accent" title="Numbered points" aria-label="Numbered points" @mousedown.prevent @click="listDesc('number')"><ListOrdered class="h-4 w-4" /></button>
              <span class="ml-auto hidden text-[11px] text-muted sm:inline">**bold** · - point · 1. numbered</span>
            </div>
            <textarea id="t-desc" ref="descBox" v-model="form.description" rows="5" class="input" :placeholder="ticketBoard ? 'Describe the issue, when it started and what you have tried' : null" @keydown="onDescKey" @focus="editingDesc = true" @blur="editingDesc = false" />
          </div>
          <p v-else class="text-sm text-muted">No description.</p>
          <DescriptionLinks v-if="t && !readonly" :task-id="t.id" :text="form.description" :attachments="(liveTask ?? t).attachments ?? []" />
        </div>
        <PmsTicketFields v-if="ticketBoard" v-model="ticket" :board="ticketBoard" :profile="profile" part="bottom" />

        <div class="grid grid-cols-2 gap-3">
          <div><label class="label" for="t-status">Status</label>
            <select id="t-status" v-model="form.columnId" class="input"><option v-for="c in (pickDestination ? statusColumns : columns)" :key="c.id" :value="c.id">{{ c.name }}</option></select></div>
          <div><label class="label" for="t-pri">Priority</label>
            <select id="t-pri" v-model="form.priority" class="input"><option v-for="p in PRIORITIES" :key="p.id" :value="p.id">{{ p.name }}</option></select></div>
          <div><label class="label" for="t-dept">Department</label>
            <select id="t-dept" v-model="form.departmentId" class="input"><option v-for="d in pickableDepartments(form.departmentId)" :key="d.id" :value="d.id">{{ deptName(d.id) }}</option></select></div>
          <div><label class="label" for="t-cat">Category</label>
            <input id="t-cat" v-model="form.category" class="input" placeholder="e.g. Move-in" /></div>
          <div><label class="label" for="t-start">Start date</label><input id="t-start" v-model="form.startDate" type="date" class="input" /></div>
          <div><label class="label" for="t-due">Deadline</label><input id="t-due" v-model="form.dueDate" type="date" class="input" /></div>
          <div><label class="label" for="t-hrs">Estimated hours</label><input id="t-hrs" v-model="form.estimatedHours" type="number" min="0" step="0.5" class="input" /></div>
          <div><label class="label" for="t-labels">Labels (comma separated)</label><input id="t-labels" v-model="form.labels" class="input" placeholder="Urgent client, Inspection" /></div>
        </div>

        <fieldset>
          <legend class="label">Assigned to</legend>
          <div class="flex flex-wrap gap-2">
            <label v-for="u in userList" :key="u.id"
              class="flex cursor-pointer items-center gap-2 rounded-full border px-3 py-1 text-xs font-semibold"
              :class="form.assignedTo.includes(u.id) ? 'border-accent bg-accent-soft text-accent' : 'border-line text-muted'">
              <input v-model="form.assignedTo" type="checkbox" :value="u.id" class="sr-only" />{{ displayOf(u) }}
            </label>
          </div>
        </fieldset>

        <div>
          <div class="mb-1 flex items-center justify-between">
            <span class="label mb-0">Checklist</span>
            <span v-if="form.subtasks.length" class="text-xs font-bold text-muted">{{ done }}/{{ form.subtasks.length }} · {{ progress }}%</span>
          </div>
          <div v-if="form.subtasks.length" class="mb-2 h-1.5 overflow-hidden rounded-full bg-line"><div class="h-full bg-accent transition-all" :style="{ width: progress + '%' }" /></div>
          <ul class="space-y-1">
            <li v-for="(s, i) in form.subtasks" :key="s.id" class="flex items-center gap-2">
              <input v-model="s.done" type="checkbox" class="accent-[var(--accent)]" :aria-label="s.title" />
              <input v-if="editingSub === s.id" :id="`sub-edit-${s.id}`" v-model="subDraft" class="input min-w-0 flex-1 py-1 text-sm" :aria-label="`Edit checklist item: ${s.title}`" maxlength="200"
                @keydown.enter.prevent="keepSub(s)" @keydown.esc.stop.prevent="cancelSub" @blur="keepSub(s)" />
              <button v-else type="button" class="min-w-0 flex-1 rounded px-1 py-0.5 text-left text-sm transition-colors hover:bg-bg disabled:hover:bg-transparent" :class="s.done && 'text-muted line-through'" :disabled="readonly" :title="readonly ? null : 'Click to edit'" @click="editSub(s)">{{ s.title }}</button>
              <button v-if="!readonly && editingSub !== s.id" type="button" class="text-muted hover:text-accent" :aria-label="`Edit ${s.title}`" @click="editSub(s)"><Pencil class="h-4 w-4" /></button>
              <button v-if="!lockedSub(s)" type="button" class="text-muted hover:text-red-600" aria-label="Remove item" @mousedown.prevent @click="form.subtasks.splice(i, 1); editingSub = ''"><Trash2 class="h-4 w-4" /></button>
            </li>
          </ul>
          <div class="mt-2 flex gap-2">
            <input v-model="newSub" class="input" placeholder="Add a checklist item" @keydown.enter.prevent="addSub" />
            <button type="button" class="btn-ghost" aria-label="Add item" @click="addSub"><Plus class="h-4 w-4" /></button>
          </div>
        </div>

        <template v-if="t">
          <TaskDeps :task="liveTask ?? t" :can-edit="!readonly" />
          <TaskAttachments :task-id="t.id" :attachments="(liveTask ?? t).attachments ?? []" :can-edit="!readonly" />
          <TaskMove v-if="!readonly" :destinations="destinations" :current-board-id="t.boardId" :load-columns="loadColumns" @move="doMove" />
          <TaskComments :task-id="t.id" :users="users" :can-comment="!readonly" :can-moderate="canModerate" :task="liveTask ?? t" />
          <TaskActivity :task-id="t.id" />
        </template>
      </fieldset>

      <footer class="flex items-center justify-between gap-2 border-t border-line px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3 sm:px-5 sm:pb-3">
        <button v-if="t && mayDelete" v-busy="busy === 'delete'" type="button" class="btn-ghost text-red-600" :disabled="!!busy && busy !== 'delete'" :aria-label="busy === 'delete' ? 'Deleting' : 'Delete'" @click="confirmDelete = true"><Trash2 class="h-4 w-4" /><span class="hidden sm:inline">{{ busy === 'delete' ? 'Deleting…' : 'Delete' }}</span></button>
        <span v-else class="hidden sm:block" />
        <div class="flex flex-1 justify-end gap-2 sm:flex-none">
          <button type="button" class="btn-ghost hidden sm:inline-flex" :disabled="!!busy" @click="requestClose">Cancel</button>
          <button v-if="!readonly" v-busy="busy === 'save'" class="btn-primary min-w-[8.5rem] flex-1 sm:flex-none" :disabled="!!busy && busy !== 'save'">{{ saveLabel }}</button>
        </div>
      </footer>
    </form>

    <Transition name="confirm" type="transition">
    <ConfirmDialog v-if="confirmDelete && ticketCard" :title="`Delete ticket ${t.pmsLink.id}?`"
      :message="`This removes the card here and deletes ${t.pmsLink.id} in the PMS too. The PMS keeps the ticket, marked deleted with your reason.`"
      reason-label="Reason for deleting" @cancel="confirmDelete = false" @confirm="doDelete" />
    <ConfirmDialog v-else-if="confirmDelete" title="Delete this task?" message="This removes the task for everyone. You can press Undo for a few seconds afterwards."
      @cancel="confirmDelete = false" @confirm="doDelete()" />
    <ConfirmDialog v-else-if="confirmLeave" title="Leave without saving?"
      :message="t ? 'You have changes in this task that are not saved. If you leave now, they will be lost.' : 'This new task has not been created yet. If you leave now, what you typed will be lost.'"
      confirm-text="Leave" cancel-text="Keep editing" @cancel="confirmLeave = false" @confirm="leaveWithoutSaving" />
    </Transition>
  </div>
</template>
