import { defineStore } from 'pinia'
import { friendlySentence } from '@/utils/errors'
import { friendly } from '@/utils/errors'
import { ref, reactive, computed, watch } from 'vue'
import { useAuthStore } from './auth'
import { useUiStore } from './ui'
import { useCompanionStore } from './companion'
import { useWorkspaceStore } from './workspace'
import { useNotificationStore } from './notifications'
import { subscribeColumns, fetchColumns, createColumn, renameColumn, deleteColumn, seedDefaultColumns, updateColumn, reorderColumns } from '@/services/columnService'
import { subscribeBoardTasks, createTask, updateTask, moveTask, moveTaskToBoard, deleteTask, moveAllTasks, setBlockedBy, fetchComments } from '@/services/taskService'
import { canFinish, waitingMessage, MAX_BLOCKERS, makesLoop } from '@/utils/deps'
import { taskHit, fileHits, commentHit, assigneeHit, MIN_COMMENT_SEARCH } from '@/utils/search'
import { fromInput, toInput } from '@/utils/dates'
import { subscribeUsers } from '@/services/userService'
import { subscribeBoardDoc, subscribeWorkspace } from '@/services/workspaceService'
import { pushToPms, raiseInPms, syncIssue, clearDeletedTickets, deleteInPms } from '@/services/pmsIssues'
import { isIssueTask, MAINTENANCE_WORKSPACE } from '@/utils/issueStatus'
import { pushLeadToPms, leadListingGone } from '@/services/pmsOwnerLeads'
import { isAirconCard, pushAirconToPms, syncAircon } from '@/services/pmsAircon'
import { isTenantLeadCard, pushTenantLeadToPms } from '@/services/pmsTenantLeads'
import { isLinkedLead, isOwnerLeadsWorkspace, isOwnerLeadsBoardDoc } from '@/utils/ownerLeadStatus'
import { startOfToday } from '@/utils/dates'
import { STEP, byPosition, positionBetween, mergeColumnOrder } from '@/utils/ordering'
import { effectiveBoardRole, legacyBoardRole, workspaceRoleFor, canEdit as roleCanEdit, canManage as roleCanManage } from '@/utils/permissions'
import { MAIN_BOARD, mergeTasks, mainColumnFor, unplaced, ownColumnFor, columnByStatus, destinations as buildDestinations } from '@/utils/aggregate'
import { BOARD_ID } from '@/utils/constants'

export const OTHER_COLUMN = '__other' // the extra column on the Main Board for tasks whose status Main does not have

// The board that is open. "main" (no board document) is the original board and keeps its original rules;
// a board WITH a document belongs to a workspace and follows workspace roles (docs/MIGRATION_PLAN.md).
//
// The MAIN BOARD page can also show the tasks of every other board the person may open ("aggregate"). Those are the same
// task records as on the workspace boards (each task exists once), shown in the Main column with the same name as its status.
export const useBoardStore = defineStore('board', () => {
  const auth = useAuthStore()
  const ui = useUiStore()
  const companion = useCompanionStore()
  const wsStore = useWorkspaceStore()
  const notif = useNotificationStore()

  const boardId = ref(BOARD_ID)
  const boardDoc = ref(null) // null = original board, or not resolved yet
  const resolved = ref(false)
  const workspace = ref(null)
  const workspaceDenied = ref(false) // the workspace of this board cannot be read (for example Super Private)
  const denied = ref(false) // Firestore refused access to this board

  const columns = ref([])
  const ownTasks = ref([]) // the tasks of THIS board
  const extraTasks = ref({}) // boardId -> tasks of the other boards (Main Board only)
  const extraColumns = ref({}) // boardId -> columns of those boards
  const fetchedColumns = ref({}) // boardId -> columns read once (move destinations)
  const users = ref({})
  const loading = ref(true)
  const error = ref('')
  const filters = reactive({ search: '', assignee: '', department: '', priority: '', deadline: '', state: '', createdDays: '' })
  let unsubs = []
  let dataUnsubs = []
  const extraStops = new Map()
  let wsUnsub = null
  let wsId = ''
  let dataLegacy = null
  let loaded = { columns: false, tasks: false }
  let running = false
  let lastOptions = {}

  const aggregateWanted = ref(false)
  const aggregate = computed(() => aggregateWanted.value && boardId.value === MAIN_BOARD)
  // tasks being deleted wait a few seconds (Undo); meanwhile they are hidden here (26 Nov 2026)
  const hidden = ref([])
  const allTasks = computed(() => (aggregate.value ? mergeTasks(ownTasks.value, ...Object.values(extraTasks.value)) : ownTasks.value))
  const tasks = computed(() => (hidden.value.length ? allTasks.value.filter((t) => !hidden.value.includes(t.id)) : allTasks.value))

  // ----- who may do what here -----
  const legacy = computed(() => resolved.value && !boardDoc.value)
  const role = computed(() => {
    if (!resolved.value) return 'none'
    if (legacy.value) return legacyBoardRole({ isDirector: auth.isAdmin, canManage: auth.canManage })
    if (workspaceDenied.value) return 'none' // a workspace this person cannot read (Super Private): no access
    return effectiveBoardRole({
      isDirector: auth.isAdmin,
      workspaceRole: workspaceRoleFor(workspace.value, auth.user?.uid, false), // (a member of a Super Private workspace counts as admin)
      workspacePrivate: !!workspace.value?.superPrivate,
      boardOverride: boardDoc.value?.members?.[auth.user?.uid],
    })
  })
  const canEdit = computed(() => roleCanEdit(role.value))
  const canManage = computed(() => roleCanManage(role.value))
  // original board: only a Director deletes columns (they see every department's tasks); workspace board: a board admin
  const canDeleteColumn = computed(() => (legacy.value ? auth.isAdmin : canManage.value))
  const boardName = computed(() => (boardDoc.value?.name ?? (legacy.value ? 'Main board' : '')))

  // the role on any board by ID (this one, or another board of a workspace)
  function roleOfBoard(id) {
    if (id === boardId.value) return role.value
    const b = wsStore.boardById(id)
    return b ? wsStore.roleOnBoard(wsStore.workspaceById(b.workspaceId), b) : legacyBoardRole({ isDirector: auth.isAdmin, canManage: auth.canManage })
  }

  // ----- loading -----
  const fail = (e) => {
    denied.value = e.code === 'permission-denied'
    error.value = friendlySentence(e)
    loading.value = false
  }

  function startData(isLegacy) {
    dataUnsubs.forEach((u) => u()); dataUnsubs = []
    dataLegacy = isLegacy
    loaded = { columns: false, tasks: false }
    loading.value = true
    error.value = ''; denied.value = false
    const done = (key) => { loaded[key] = true; loading.value = !(loaded.columns && loaded.tasks) }
    dataUnsubs = [
      subscribeColumns(boardId.value, (c) => { columns.value = c; done('columns') }, fail),
      subscribeBoardTasks(
        { boardId: boardId.value, legacy: isLegacy, isAdmin: auth.isAdmin, departmentId: auth.profile.departmentId, uid: auth.user.uid },
        (t) => { ownTasks.value = t; done('tasks') }, fail,
      ),
    ]
  }

  function onBoard(b) {
    boardDoc.value = b
    resolved.value = true
    if (b && b.workspaceId !== wsId) { // follow the board's workspace (its members decide the roles)
      wsUnsub?.(); wsId = b.workspaceId; workspace.value = null; workspaceDenied.value = false
      wsUnsub = subscribeWorkspace(wsId, (w) => { workspace.value = w; workspaceDenied.value = !w }, () => { workspace.value = null; workspaceDenied.value = true })
    } else if (!b && wsUnsub) { wsUnsub(); wsUnsub = null; wsId = ''; workspace.value = null; workspaceDenied.value = false }
    const isLegacy = !b
    if (dataLegacy !== isLegacy) startData(isLegacy)
  }

  // ----- the other boards, for the Main Board page -----
  // every board the person may open (workspace not archived, board not archived, some role on it), except this one
  const accessibleBoards = computed(() => {
    const out = []
    for (const w of wsStore.workspaces) {
      if (w.archived) continue
      for (const b of wsStore.boards[w.id] ?? []) {
        if (b.archived || b.id === boardId.value) continue
        if (wsStore.roleOnBoard(w, b) !== 'none') out.push({ board: b, workspace: w })
      }
    }
    return out
  })
  function dropExtra(id) {
    extraStops.get(id)?.forEach((s) => s()); extraStops.delete(id)
    const t = { ...extraTasks.value }; delete t[id]; extraTasks.value = t
    const c = { ...extraColumns.value }; delete c[id]; extraColumns.value = c
  }
  function syncExtras() {
    const want = new Set(aggregate.value && resolved.value ? accessibleBoards.value.map((x) => x.board.id) : [])
    for (const id of [...extraStops.keys()]) if (!want.has(id)) dropExtra(id)
    for (const id of want) {
      if (extraStops.has(id)) continue
      extraStops.set(id, [
        // one listener per board, so the server can check each board's access separately; a board that cannot be read is left out
        subscribeBoardTasks({ boardId: id, legacy: false }, (t) => { extraTasks.value = { ...extraTasks.value, [id]: t } }, () => dropExtra(id)),
        subscribeColumns(id, (c) => { extraColumns.value = { ...extraColumns.value, [id]: c } }, () => {}),
      ])
    }
  }
  watch([aggregate, accessibleBoards, resolved], syncExtras)

  function start(id, options = {}) {
    stop()
    running = true
    lastOptions = options
    boardId.value = id || ui.activeBoardId || BOARD_ID
    aggregateWanted.value = !!options.aggregate
    resolved.value = false; boardDoc.value = null; workspace.value = null; workspaceDenied.value = false; denied.value = false
    columns.value = []; ownTasks.value = []; extraTasks.value = {}; extraColumns.value = {}
    loading.value = true; error.value = ''
    unsubs = [
      subscribeUsers((u) => (users.value = u), () => {}),
      subscribeBoardDoc(boardId.value, onBoard, fail),
    ]
  }
  function stop() {
    running = false
    unsubs.forEach((u) => u()); unsubs = []
    dataUnsubs.forEach((u) => u()); dataUnsubs = []
    for (const id of [...extraStops.keys()]) dropExtra(id)
    wsUnsub?.(); wsUnsub = null; wsId = ''; dataLegacy = null
  }
  // another board was chosen (board picker, workspace page): reload everything for it
  watch(() => ui.activeBoardId, (id) => { if (running && id !== boardId.value) start(id, lastOptions) })

  // ----- filtering -----
  const hasFilters = computed(() => Object.values(filters).some(Boolean))
  const clearFilters = () => Object.keys(filters).forEach((k) => (filters[k] = ''))

  function matches(t) {
    const f = filters
    // the search box also finds tasks by who they are assigned to, the names of their attached files and their comments (26 Nov 2026)
    if (f.search && !taskHit(t, f.search) && !assigneeHit(t, users.value, f.search) && !fileHits(t, f.search).length && !(commentIndex.value[t.id] ?? []).some((c) => commentHit(c, f.search))) return false
    if (f.assignee) {
      const id = f.assignee === 'me' ? auth.user.uid : f.assignee
      if (!t.assignedTo?.includes(id)) return false
    }
    if (f.department && t.departmentId !== f.department) return false
    if (f.state === 'done' && !t.completedAt) return false // the dashboard cards: Completed / Pending
    if (f.state === 'open' && t.completedAt) return false
    if (f.createdDays && (t.createdAt?.toMillis?.() ?? Date.now()) < Date.now() - Number(f.createdDays) * 86400000) return false
    if (f.priority && t.priority !== f.priority) return false
    if (f.deadline) {
      const due = t.dueDate?.toDate?.()
      const today = startOfToday()
      const weekEnd = new Date(today); weekEnd.setDate(today.getDate() + 7)
      if (f.deadline === 'none') return !due
      if (!due) return false
      if (f.deadline === 'overdue') return due < today && !t.completedAt
      if (f.deadline === 'today') return due.getTime() === today.getTime()
      if (f.deadline === 'week') return due >= today && due <= weekEnd
    }
    return true
  }
  // ----- comments for search: read once per task (at most 80 tasks, the most recently changed), kept for 3 minutes -----
  const commentIndex = ref({}) // taskId -> comments
  const commentsLoading = ref(false)
  const commentReadAt = new Map()
  async function loadCommentsForSearch() {
    if ((filters.search ?? '').trim().length < MIN_COMMENT_SEARCH) return
    const now = Date.now()
    const want = [...tasks.value]
      .sort((a, b) => (b.updatedAt?.toMillis?.() ?? 0) - (a.updatedAt?.toMillis?.() ?? 0))
      .slice(0, 80)
      .filter((t) => now - (commentReadAt.get(t.id) ?? 0) > 180000)
    if (!want.length) return
    commentsLoading.value = true
    want.forEach((t) => commentReadAt.set(t.id, now))
    const got = await Promise.all(want.map((t) => fetchComments(t.id).then((c) => [t.id, c]).catch(() => [t.id, []])))
    commentIndex.value = { ...commentIndex.value, ...Object.fromEntries(got) }
    commentsLoading.value = false
  }
  let searchTimer = null
  watch(() => filters.search, () => { clearTimeout(searchTimer); searchTimer = setTimeout(loadCommentsForSearch, 350) })

  const activeColumns = computed(() => columns.value.filter((c) => !c.archived))
  const archivedColumns = computed(() => columns.value.filter((c) => c.archived))
  const filtered = computed(() => tasks.value.filter(matches))

  // On the Main Board page a task from another board sits in the Main column named like its status
  const columnOf = (t) => (aggregate.value ? mainColumnFor(t, activeColumns.value)?.id ?? null : t.columnId)
  const unplacedTasks = computed(() => (aggregate.value ? unplaced(tasks.value, activeColumns.value).filter(matches) : []))
  const tasksIn = (columnId) => {
    if (!aggregate.value) return tasks.value.filter((t) => t.columnId === columnId && matches(t))
    if (columnId === OTHER_COLUMN) return unplacedTasks.value
    return tasks.value.filter((t) => columnOf(t) === columnId && matches(t)).sort(byPosition)
  }
  const taskCount = (columnId) => {
    if (!aggregate.value) return tasks.value.filter((t) => t.columnId === columnId).length
    if (columnId === OTHER_COLUMN) return unplaced(tasks.value, activeColumns.value).length
    return tasks.value.filter((t) => columnOf(t) === columnId).length
  }
  const ownTaskCount = (columnId) => ownTasks.value.filter((t) => t.columnId === columnId).length // for deleting a column

  // the columns of any board we know about (this one, another one listed on the Main Board, or one read for a move)
  const columnsFor = (id) => (id === boardId.value ? columns.value : extraColumns.value[id] ?? fetchedColumns.value[id] ?? [])
  async function loadColumnsFor(id) {
    if (columnsFor(id).length) return columnsFor(id)
    const cols = await fetchColumns(id)
    fetchedColumns.value = { ...fetchedColumns.value, [id]: cols }
    return cols
  }
  const columnNameOf = (t) => columnsFor(t.boardId).find((c) => c.id === t.columnId)?.name ?? t.status ?? ''
  // a small "IT Workspace › Support" tag for tasks that belong to another board than the one being shown
  function boardLabelOf(t) {
    if (!aggregate.value || t.boardId === boardId.value) return ''
    const b = wsStore.boardById(t.boardId)
    const w = b && wsStore.workspaceById(b.workspaceId)
    return b ? `${w?.name ?? ''} › ${b.name}` : ''
  }

  // where a task can be created or moved to: only boards the person may add tasks to
  const destinations = computed(() => buildDestinations({
    workspaces: wsStore.workspaces, boardsByWs: wsStore.boards, roleOf: (w, b) => wsStore.roleOnBoard(w, b), includeMain: !wsStore.boardById(MAIN_BOARD),
  }))

  // ----- positions -----
  const endPosition = (columnId) => {
    const list = tasks.value.filter((t) => t.columnId === columnId)
    return list.length ? Math.max(...list.map((t) => t.position)) + STEP : STEP
  }

  // `onFail` puts the screen back to what is saved, e.g. a card that was dragged but refused by the server
  // every save goes through here, so the loading bar at the top moves while it runs (25 Nov 2026)
  async function run(fn, errorMessage, onFail) {
    try { return await ui.track(fn) } catch (e) {
      console.error(e)
      ui.toast(`${errorMessage}: ${friendly(e)}`, 'error')
      onFail?.()
    }
  }
  const resetTasks = () => { ownTasks.value = [...ownTasks.value]; extraTasks.value = { ...extraTasks.value } }
  const resetColumns = () => { columns.value = [...columns.value] }

  // ----- PMS Maintenance tickets (docs/PMS_LINK.md, "Maintenance tickets") -----
  // A board of the Maintenance workspace: each of its tasks is a PMS ticket (IS-0001). A ticket's card is written to the
  // PMS first (pushToPms) and only changed here when the PMS accepts, so both sides always agree.
  function isMaintenanceBoard(id) {
    const b = id === boardId.value ? boardDoc.value : wsStore.boardById(id)
    if (!b) return false
    const w = workspace.value?.id === b.workspaceId ? workspace.value : wsStore.workspaceById(b.workspaceId)
    return !!w && !w.archived && w.name === MAINTENANCE_WORKSPACE
  }
  // ----- PMS Owner Leads (docs/PMS_LINK.md, "Owner Leads") -----
  // A card of the Owner Leads board linked to a PMS listing (NL-0001): its column (the lead status), title and description are written
  // to the PMS first (pushLeadToPms) and only changed here when the PMS accepts.
  function isOwnerLeadsBoard(id) {
    const b = id === boardId.value ? boardDoc.value : wsStore.boardById(id)
    if (!b) return false
    const w = workspace.value?.id === b.workspaceId ? workspace.value : wsStore.workspaceById(b.workspaceId)
    return isOwnerLeadsWorkspace(w) && isOwnerLeadsBoardDoc(b)
  }
  const isLeadCard = (t) => isLinkedLead(t) && isOwnerLeadsBoard(t.boardId)

  // Opening a Maintenance board removes the cards of tickets deleted in the PMS (once per board per visit of the app)
  const checkedBoards = new Set()
  watch([loading, resolved, workspace], async () => {
    const id = boardId.value
    if (loading.value || !resolved.value || checkedBoards.has(id) || !isMaintenanceBoard(id)) return
    checkedBoards.add(id)
    const removed = await clearDeletedTickets(ownTasks.value).catch(() => [])
    if (removed.length) ui.toast(`Removed ${removed.length} card${removed.length === 1 ? '' : 's'} of ticket${removed.length === 1 ? '' : 's'} deleted in the PMS: ${removed.join(', ')}`)
  })

  // the board, when it is a Maintenance board (the task form then shows the PMS "Raise a ticket" fields), else null
  const ticketBoardFor = (id) => (isMaintenanceBoard(id) ? (id === boardId.value ? boardDoc.value : wsStore.boardById(id)) : null)
  // A task added on a Maintenance board: the ticket is raised in the PMS (with the form's PMS fields), the server makes
  // its task (in the Open column), then what else was filled in is saved on it and it goes to the column it was added to.
  async function addTicketTask(data, column, destBoardId, workspaceId, ticket) {
    if (!ticket?.choices) throw new Error('The PMS ticket details are missing. Close the form and try again')
    const { id } = await raiseInPms({ ...ticket, title: data.title, body: data.description ?? '' }, ticket.choices, auth.profile)
    let made
    try { made = await syncIssue(id, destBoardId) } catch (e) {
      throw new Error(`${id} was raised in the PMS, but its card could not be made here (${e.message}). It appears after the ticket's next change in the PMS`)
    }
    if (!made.taskId) throw new Error(`${id} was raised in the PMS but not sent here: ${made.skipped}`)
    // the rest of the form; the department stays the ticket's (Operations / Procurement), the labels keep PMS and the IS number
    const { title, description, departmentId, ...rest } = data
    const extra = Object.fromEntries(Object.entries(rest).filter(([, v]) => v != null && v !== '' && !(Array.isArray(v) && !v.length)))
    if (extra.labels) extra.labels = [...new Set(['PMS', id, ...extra.labels])]
    if (Object.keys(extra).length) await updateTask(made.taskId, extra, [], auth.profile)
    const task = { id: made.taskId, boardId: made.boardId, columnId: made.columnId, pmsLink: { type: 'issue', id } }
    if (made.columnId !== column.id) { // the column it was added to
      await pushToPms(task, { column, columns: columnsFor(destBoardId) }, auth.profile)
      await moveTask(task, column, endPosition(column.id), auth.profile)
    }
    notif.taskAssigned({ id: made.taskId, title: data.title, boardId: made.boardId, workspaceId }, data.assignedTo ?? [])
    ui.toast(`Ticket ${id} raised in the PMS`)
    companion.react('created')
    return true
  }

  // ----- tasks -----
  // `destBoardId`: on the Main Board a task can be created in any workspace board the person may add to; on a workspace
  // board it is always this board (and this workspace).
  // Resolves true when the task was made (the form closes), otherwise undefined (the form stays open)
  const addTask = (data, columnId, destBoardId = boardId.value, ticket = null) => run(async () => {
    if (!['admin', 'member'].includes(roleOfBoard(destBoardId))) { ui.toast('You cannot add tasks to that board', 'error'); return }
    const column = columnsFor(destBoardId).find((c) => c.id === columnId)
    if (!column) { ui.toast('Choose a column for the task', 'error'); return }
    const workspaceId = destBoardId === boardId.value ? boardDoc.value?.workspaceId ?? null : wsStore.boardById(destBoardId)?.workspaceId ?? null
    if (isMaintenanceBoard(destBoardId)) return addTicketTask(data, column, destBoardId, workspaceId, ticket)
    const id = await createTask(data, column, endPosition(columnId), auth.profile, workspaceId)
    notif.taskAssigned({ id, title: data.title, boardId: destBoardId, workspaceId }, data.assignedTo ?? [])
    ui.toast('Task created')
    companion.react('created')
    return true
  }, 'Could not create task')

  // `quiet`: no "Task saved" message (changing many tasks at once shows one message at the end)
  const saveTask = (task, changes, notes, { quiet = false } = {}) => run(async () => {
    const column = columnsFor(task.boardId).find((c) => c.id === changes.columnId)
    const moving = !!column && column.id !== task.columnId
    if (moving && column.isDone && !canFinish(task, tasks.value)) { ui.toast(waitingMessage(task, tasks.value), 'error'); return false }
    // a ticket's card: status, title and description go to the PMS first (it may refuse); other fields are TMS only
    if (isIssueTask(task) && (moving || 'title' in changes || 'description' in changes)) {
      await pushToPms(task, {
        column: moving ? column : null, columns: columnsFor(task.boardId),
        title: 'title' in changes ? changes.title : null, description: 'description' in changes ? changes.description : null,
      }, auth.profile)
    }
    if (isLeadCard(task) && (moving || 'title' in changes || 'description' in changes)) {
      await pushLeadToPms(task, { column: moving ? column : null, title: 'title' in changes ? changes.title : null,
        description: 'description' in changes ? (changes.description ?? '') : null }, auth.profile)
    }
    // a Tenant Leads card changing column: the lead's status is written to the PMS first (it may refuse)
    if (isTenantLeadCard(task) && moving) await pushTenantLeadToPms(task, column, auth.profile)
    // an aircon card's checklist: ticks, new and renamed aircons go to the PMS first (it may refuse); 3 Dec 2026
    const airconChecklist = isAirconCard(task) && 'subtasks' in changes
    if (airconChecklist) changes.subtasks = await pushAirconToPms(task, changes.subtasks, auth.profile) ?? changes.subtasks
    if (column) { // moved from the status dropdown (a column of the task's own board)
      await moveTask(task, column, endPosition(column.id), auth.profile)
      if (task.columnId !== column.id) notif.taskMoved(task, column.name, column.isDone)
      if (column.isDone && task.columnId !== column.id) companion.react('completed')
      delete changes.columnId
    }
    if (Object.keys(changes).length) await updateTask(task.id, changes, notes, auth.profile)
    if (changes.assignedTo) notif.taskAssigned(task, changes.assignedTo.filter((id) => !(task.assignedTo ?? []).includes(id)))
    if (!quiet) ui.toast('Task saved')
    return true
  }, 'Could not save task')

  // Moves the task (same record, same ID) to a column of another workspace board
  const moveToBoard = (task, destValue, columnId) => run(async () => {
    const dest = destinations.value.find((d) => d.value === destValue)
    if (!dest) { ui.toast('You cannot move tasks to that board', 'error'); return false }
    const cols = await loadColumnsFor(dest.boardId)
    const column = cols.find((c) => c.id === columnId) ?? columnByStatus(cols, task.status) ?? cols.find((c) => !c.archived)
    if (!column) { ui.toast('That board has no columns yet', 'error'); return false }
    if (column.isDone && !task.completedAt && !canFinish(task, tasks.value)) { ui.toast(waitingMessage(task, tasks.value), 'error'); return false }
    const known = tasks.value.some((t) => t.columnId === column.id)
    if (isLeadCard(task)) { // a PMS listing's card stays on the Owner Leads board; a column change there goes to the PMS
      if (dest.boardId !== task.boardId) { ui.toast(`${task.pmsLink.id}'s card stays on the Owner Leads board (it is a PMS listing)`, 'error'); return false }
      await pushLeadToPms(task, { column }, auth.profile)
    }
    if (isTenantLeadCard(task) && task.columnId !== column.id) await pushTenantLeadToPms(task, column, auth.profile)
    if (isIssueTask(task)) { // a ticket's card: its status, and its property when it goes to another property's board
      const toBoard = wsStore.boardById(dest.boardId)
      const property = dest.boardId !== task.boardId && isMaintenanceBoard(dest.boardId) && toBoard ? { name: toBoard.name, id: toBoard.pmsPropertyId || null } : null
      await pushToPms(task, { column, columns: cols, property }, auth.profile)
    }
    await moveTaskToBoard(task, dest, column, known ? endPosition(column.id) : Date.now(), auth.profile)
    notif.taskMoved(task, `${dest.label} › ${column.name}`, column.isDone)
    if (column.isDone) companion.react('completed')
    ui.toast(`Moved to ${dest.label}`)
    return true
  }, 'Could not move the task')

  // A PMS ticket's card: the ticket is deleted in the PMS first (Directors, with a reason; it may refuse), then the server
  // removes the card with its activity records. Resolves true when deleted (the task window then closes).
  const removeTask = (task, reason = '') => run(async () => {
    // A PMS listing's card: deleted only once a Director has deleted the listing in the PMS (13 Nov 2026)
    if (isLeadCard(task)) {
      if (!(await leadListingGone(task))) { ui.toast(`${task.pmsLink.id} is a PMS listing: move its card to Cancelled, or a Director deletes the listing in the PMS first`, 'error'); return }
      await deleteTask(task.id)
      ui.toast(`Task deleted (${task.pmsLink.id} was already deleted in the PMS)`)
      return true
    }
    if (isIssueTask(task)) {
      const id = task.pmsLink.id
      await deleteInPms(task, reason, auth.profile)
      try { await syncIssue(id) } catch { await deleteTask(task.id) } // the server could not be reached: remove the card here
      ui.toast(`Ticket ${id} deleted, here and in the PMS`)
      return true
    }
    hideThenDelete([task], `“${task.title}” deleted`)
    return true
  }, 'Could not delete task')

  // Undo (26 Nov 2026): the tasks disappear at once, and are really deleted after 6 seconds unless Undo is pressed.
  // Tickets and PMS listings are not included: their delete goes through the PMS straight away.
  function hideThenDelete(list, message) {
    const ids = list.map((t) => t.id)
    hidden.value = [...hidden.value, ...ids]
    const unhide = () => { hidden.value = hidden.value.filter((id) => !ids.includes(id)) }
    ui.undoable({
      message,
      undo: unhide,
      commit: async () => {
        try { for (const id of ids) await ui.track(() => deleteTask(id)) } finally { unhide() }
      },
    })
  }

  // ----- many tasks at once (List page, 26 Nov 2026) -----
  const plainTask = (t) => !isIssueTask(t) && !isLeadCard(t)
  const canChange = (t) => ['admin', 'member'].includes(roleOfBoard(t.boardId))
  const canRemove = (t) => roleOfBoard(t.boardId) === 'admin' || (roleOfBoard(t.boardId) === 'member' && t.createdBy === auth.user.uid)
  // kind: 'column' (value = a column NAME, matched on each task's own board), 'assign' (a user ID), 'priority', 'due' ("YYYY-MM-DD" or '')
  async function bulkChange(list, kind, value) {
    let done = 0
    const skipped = []
    for (const t of list) {
      if (!canChange(t)) { skipped.push(t); continue }
      let changes, notes
      if (kind === 'column') {
        const col = columnsFor(t.boardId).find((c) => !c.archived && c.name.toUpperCase() === String(value).toUpperCase())
        if (!col || col.id === t.columnId) { if (!col) skipped.push(t); continue }
        changes = { columnId: col.id }; notes = []
      } else if (kind === 'assign') {
        if ((t.assignedTo ?? []).includes(value)) continue
        changes = { assignedTo: [...(t.assignedTo ?? []), value] }; notes = ['changed assigned to']
      } else if (kind === 'priority') {
        if (t.priority === value) continue
        changes = { priority: value }; notes = ['changed priority']
      } else if (kind === 'due') {
        if (toInput(t.dueDate) === value) continue
        changes = { dueDate: fromInput(value) }; notes = ['changed due date']
      } else continue
      if (await saveTask(t, changes, notes, { quiet: true })) done++
      else skipped.push(t)
    }
    if (done) ui.toast(`${done} task${done === 1 ? '' : 's'} changed`)
    if (skipped.length) ui.toast(`${skipped.length} task${skipped.length === 1 ? ' was' : 's were'} not changed (no permission, a missing column, or still waiting on another task)`, 'error')
    return done
  }
  function bulkRemove(list) {
    const ok = list.filter((t) => canRemove(t) && plainTask(t))
    const left = list.length - ok.length
    if (ok.length) hideThenDelete(ok, ok.length === 1 ? `“${ok[0].title}” deleted` : `${ok.length} tasks deleted`)
    if (left) ui.toast(`${left} task${left === 1 ? ' was' : 's were'} not deleted: you can only delete your own tasks, and PMS tickets are deleted from their task window`, 'error')
    return ok.length
  }

  // a new deadline from the Calendar page (a card dropped on another day); key = "YYYY-MM-DD"
  const setDue = (task, key) => (toInput(task.dueDate) === key ? Promise.resolve(false) : saveTask(task, { dueDate: fromInput(key) }, ['changed due date'], { quiet: true }).then((ok) => { if (ok) ui.toast(`Deadline moved to ${fromInput(key).toDate().toLocaleDateString('en-MY', { day: 'numeric', month: 'short' })}`); return ok }))

  // ----- dependencies (26 Nov 2026) -----
  const addBlocker = (task, blockerId) => run(async () => {
    const list = task.blockedBy ?? []
    if (list.includes(blockerId)) return true
    if (list.length >= MAX_BLOCKERS) { ui.toast(`A task can wait on up to ${MAX_BLOCKERS} tasks`, 'error'); return false }
    if (makesLoop(task.id, blockerId, tasks.value)) { ui.toast('That would make the two tasks wait on each other forever', 'error'); return false }
    const other = tasks.value.find((t) => t.id === blockerId)
    await setBlockedBy(task.id, [...list, blockerId], auth.profile, { action: 'now waits on', detail: other?.title ?? '' })
    return true
  }, 'Could not add it')
  const removeBlocker = (task, blockerId) => run(async () => {
    const other = tasks.value.find((t) => t.id === blockerId)
    await setBlockedBy(task.id, (task.blockedBy ?? []).filter((id) => id !== blockerId), auth.profile, { action: 'no longer waits on', detail: other?.title ?? 'a task' })
    return true
  }, 'Could not remove it')

  // Called after a drop. `ids` is the final card order of the target column as shown on screen.
  // Cards being saved after a drag: { [taskId]: 'saving' | 'saved' }. TaskCard shows "Syncing" then a tick.
  const syncState = reactive({})
  async function dropTask(args) {
    const id = args.taskId
    syncState[id] = 'saving'
    const ok = await dropTaskNow(args)
    if (ok) {
      syncState[id] = 'saved'
      setTimeout(() => { if (syncState[id] === 'saved') delete syncState[id] }, 1400)
    } else delete syncState[id]
  }

  const dropTaskNow = ({ taskId, columnId, ids }) => run(async () => {
    const task = tasks.value.find((t) => t.id === taskId)
    const target = columns.value.find((c) => c.id === columnId) // a column of THIS board
    if (!task || !target) { resetTasks(); return } // e.g. dropped into the "other statuses" column
    let column = target
    if (aggregate.value && task.boardId !== boardId.value) {
      // a task of another board moves to the column of ITS OWN board that has the same name
      if (!['admin', 'member'].includes(roleOfBoard(task.boardId))) { ui.toast('You can only view tasks on that board', 'error'); resetTasks(); return }
      column = ownColumnFor(target, columnsFor(task.boardId))
      if (!column) {
        ui.toast(`“${boardLabelOf(task)}” has no column called “${target.name}”. Move the task on its own board.`, 'error'); resetTasks(); return
      }
    }
    const i = ids.indexOf(taskId)
    const prev = tasks.value.find((t) => t.id === ids[i - 1])
    const next = tasks.value.find((t) => t.id === ids[i + 1])
    const position = positionBetween(prev?.position, next?.position)
    if (task.columnId === column.id && task.position === position) return
    if (column.isDone && task.columnId !== column.id && !canFinish(task, tasks.value)) { ui.toast(waitingMessage(task, tasks.value), 'error'); resetTasks(); return }
    // a ticket's card changing column: the PMS first (it refuses, e.g., a locked Completed ticket; the card then goes back)
    if (task.columnId !== column.id) await pushToPms(task, { column, columns: columnsFor(task.boardId) }, auth.profile)
    if (task.columnId !== column.id && isLeadCard(task)) await pushLeadToPms(task, { column }, auth.profile)
    if (task.columnId !== column.id && isTenantLeadCard(task)) await pushTenantLeadToPms(task, column, auth.profile)
    await moveTask(task, column, position, auth.profile)
    if (task.columnId !== column.id) notif.taskMoved(task, column.name, column.isDone)
    if (column.isDone && task.columnId !== column.id) companion.react('completed') // a card dropped into a completed column
    return true
  }, 'Could not move task', resetTasks)

  // ----- columns -----
  const addColumn = (name) => run(async () => {
    const last = columns.value.length ? columns.value[columns.value.length - 1].position : 0
    await createColumn(boardId.value, name, last + STEP)
    ui.toast('Column added')
  }, 'Could not add column')
  const rename = (column, name) => run(async () => {
    await renameColumn(column, name, ownTasks.value.filter((t) => t.columnId === column.id).map((t) => t.id))
    await pushColumnToTickets({ ...column, name }, columns.value.map((c) => (c.id === column.id ? { ...c, name } : c)))
  }, 'Could not rename column')
  // The PMS shows each ticket's column name: after a rename (or a column's tasks moving) tell the tickets in it.
  // Best effort: a ticket the person may not change, or a Completed one, keeps its old name. Returns the IS numbers that failed.
  async function pushColumnToTickets(column, cols, quiet = true) {
    const linked = ownTasks.value.filter((t) => t.columnId === column.id && isIssueTask(t))
    const results = await Promise.allSettled(linked.map((t) => pushToPms(t, { column, columns: cols, quiet }, auth.profile)))
    return linked.filter((_, i) => results[i].status === 'rejected').map((t) => t.pmsLink.id)
  }
  const updateColumnSettings = (column, changes) => run(() => updateColumn(column.id, changes), 'Could not update column')
  const archiveColumn = (column, archived) => run(async () => {
    await updateColumn(column.id, { archived })
    ui.toast(archived ? 'Column archived' : 'Column restored')
  }, 'Could not update column')

  // `ids` = visible column IDs in their new on-screen order. Archived columns keep their own slots.
  const moveColumn = (ids) => run(async () => {
    const merged = mergeColumnOrder(columns.value, ids.filter((id) => id !== OTHER_COLUMN))
    if (merged) await reorderColumns(merged)
  }, 'Could not reorder columns', resetColumns)

  // Deleting a column never deletes its tasks: they are moved to `targetId` first. (Only this board's own tasks are in it.)
  const removeColumn = (column, targetId) => run(async () => {
    if (ownTaskCount(column.id) > 0) {
      const target = columns.value.find((c) => c.id === targetId)
      if (!target) { ui.toast('Choose where to move the tasks first', 'error'); return }
      const tickets = ownTasks.value.filter((t) => t.columnId === column.id && isIssueTask(t))
      const leads = ownTasks.value.filter((t) => t.columnId === column.id && isLeadCard(t))
      const moved = await moveAllTasks(column, target, auth.profile)
      ui.toast(`${moved} task${moved === 1 ? '' : 's'} moved to ${target.name}`)
      // tickets of the moved cards follow the new column; any the PMS refused are named so they can be changed there
      const results = await Promise.allSettled(tickets.map((t) => pushToPms(t, { column: target, columns: columns.value }, auth.profile)))
      const failed = tickets.filter((_, i) => results[i].status === 'rejected').map((t) => t.pmsLink.id)
      const leadResults = await Promise.allSettled(leads.map((t) => pushLeadToPms(t, { column: target }, auth.profile)))
      failed.push(...leads.filter((_, i) => leadResults[i].status === 'rejected').map((t) => t.pmsLink.id))
      if (failed.length) ui.toast(`Not changed in the PMS (change them there): ${failed.join(', ')}`, 'error')
    }
    await deleteColumn(column.id)
    ui.toast('Column deleted')
  }, 'Could not delete column')
  const seedColumns = () => run(() => seedDefaultColumns(boardId.value), 'Could not create columns')

  return {
    boardId, boardDoc, workspace, legacy, resolved, role, canEdit, canManage, canDeleteColumn, boardName, denied, aggregate,
    columns, activeColumns, archivedColumns, tasks, ownTasks, filtered, users, loading, error, filters, hasFilters,
    unplacedTasks, destinations,
    start, stop, clearFilters, tasksIn, columnsFor, loadColumnsFor, columnNameOf, boardLabelOf, roleOfBoard, ticketBoardFor,
    addTask, saveTask, moveToBoard, removeTask, dropTask, syncState, addColumn, rename, updateColumnSettings, archiveColumn, moveColumn,
    taskCount, ownTaskCount, removeColumn, seedColumns,
    bulkChange, bulkRemove, canChange, canRemove, setDue, addBlocker, removeBlocker, commentIndex, commentsLoading,
  }
})
