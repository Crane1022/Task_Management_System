# Link with the Widebed PMS

The Task Management System (TMS) and the Widebed PMS are two separate Firebase projects. Neither reads the other's database. Two Vercel functions in `api/` connect them. Both check the caller's **PMS ID token** with `firebase-admin`, using only the PMS project ID (`widebed-pmsdashboard`). They then read the caller's PMS staff record `users/{uid}` (role, active) from the PMS REST API, using the caller's own token. No PMS key is needed and none is shared.

| Function | Called by | What it does |
|---|---|---|
| `POST /api/pms-login` | the TMS login page | Takes a PMS ID token and returns a TMS custom token for the **same uid**. On the first sign-in it creates `users/{uid}` (`employee`, no department, `pmsRole`). It never overwrites role or department. |
| `POST /api/pms-task` | the PMS (`src/lib/tms.js` there) | `create` (Directors only), `update` (Director, an assignee or same-department Procurement: note, completed, checklist ticks or full checklist sync), `list` (by `pmsLink`), `inbox` (unlinked tasks of a department), `link` (point a board task at a PMS record), `ownerLeads`, `moveOwnerLead` and `commentOwnerLead` (the Owner Leads board) |

Staff sign in here with their **PMS email and password**. There is no sign-up. Accounts are made on the PMS Staff accounts page, and a Director (role super_admin) sets department and role on the **Staff** page here. Someone switched off in the PMS is refused at sign-in. A signed-in tab re-checks every 30 minutes and on each load, so they are signed out within half an hour.

## Messages (`/api/pms-task`)

Headers: `Authorization: Bearer <PMS ID token>` and `Content-Type: application/json`. Body: `{ action, taskId?, data }`.

| action | who | data | reply |
|---|---|---|---|
| `create` | Director | `title`, `details`, `assigneeUids[]` (PMS uids), `dueDate` `'YYYY-MM-DD'`, `departmentId` (optional, an id from `DEPARTMENTS`), `priority`, `subtasks` `['text', …]`, `pmsLink` `{ type, id }` | `{ ok, taskId }` |
| `update` | Director, assignee, or a Procurement user when the task is in the Procurement department | `taskId` + `text` (a note in the activity log), `completed` true/false, `subtasks` `[{ id, done }]` (ticks) **or** `[{ title, done }]` (the whole checklist: same order, ids kept for titles already there, others removed; an unchanged checklist is not an error) | `{ ok, status, completed }` |
| `list` | any active PMS staff | `{ type, id }` (the `pmsLink`) | `{ ok, tasks: [{ id, title, status, completed, departmentId, subtasksDone, subtasksTotal, assigneeUids, dueDate, completedAt, … }] }` |
| `inbox` | Director, Procurement | Director: `departmentId` (default `procurement`); Procurement: always its own department | `{ ok, departmentId, tasks: [{ id, title, description, status, priority, dueDate, createdAt, createdByName, subtasksTotal }] }`: open tasks with no `pmsKey`, oldest first, up to 50 |
| `link` | Director, or a user whose department (from their PMS role) is the task's | `taskId` + `pmsLink` `{ type, id }` | `{ ok, taskId, pmsKey }`; 409 if the task is linked to another record already (the same link again is fine) |
| `maintenanceBoards` | any active PMS staff | none | `{ boards: [{ id, name, pmsPropertyId }] }`: the property boards of the Maintenance workspace |
| `aircon` | Director, Operations, or the PMS custom role named Maintenance | `propertyId` (a PMS property ID) | `{ ok, propertyId, boardId, due, created, updated, completed, reopened, unchanged }`. See **Aircon services** below |
| `issue` | any active PMS staff who can see the ticket in the PMS | `id` (`IS-0001`), `boardId` (optional: a Maintenance board for a new task) | `{ ok, taskId, boardId, columnId, column, status }`; `taskId: null` with `skipped` for a Completed ticket that has no task yet. See **Maintenance tickets** below |
| `ownerLeads` | Director, Procurement, Marketing, Operations | none | `{ ok, boardId, leads: [{ taskId, title, description, createdAt, updatedAt, dueDate, column, status, assigneeUids, createdByName, pmsLink }] }`: every card of the Owner Leads board, oldest first. See **Owner Leads** below |
| `moveOwnerLead` | Director, Procurement | `taskId` + `status` (`new`, `progress`, `signed`, `live`, `cancelled`) | `{ ok, taskId, column, status, moved }`: the card goes to the end of that status's column, in any direction |
| `commentOwnerLead` | Director, Procurement, Marketing, Operations | `taskId` + `text` | `{ ok, taskId, commentId }`: a comment on an Owner Leads card under the caller's name (the PMS sends a listing's Remarks when they are filled in or changed) |

The PMS New Owner Listings page uses these: Procurement tasks made on the board show in its "From task system" inbox; **Start listing** makes NL-000n and calls `link`; every save sends one `update` (a note of what changed, the listing's checklist as `[{ title, done }]`, and `completed: true` when the listing goes Live). Its Marketing stage `create`s a separate Marketing task (Director) and reads progress with `list`. A department comes from the PMS role (`DEPT_FOR_PMS_ROLE`, procurement -> `procurement`).

New tasks go to the first open board column (the same one the "New task" button uses), at the end of that column. Their checklist items take the TaskModal shape `{ id, title, done }`, and each one gets a `task_activities` entry. `completed: true` moves the task to the board's done column (`isDone`); `false` moves it back to the first open column. With no done column, only `completedAt` is set. If no department is sent, the first assignee's TMS department is used, or a guess from their PMS role, or `management`. An assignee who has never signed in gets a placeholder profile (`stub: true`) built from their PMS staff record.

Errors come back as `{ error }` with status 400 (bad input), 401 (not a PMS login), 403 (no access / not allowed), 404 (no such task), 409 (the board has no columns, or the task is linked to another PMS record).

## Maintenance tickets (PMS Issues <-> the Maintenance workspace)

Every **Customer** ticket on the PMS Issues page (a guest or tenant's problem at a unit), whatever roles are tagged, has one task in the TMS workspace named **Maintenance**. **In-house** tickets (office, staff or company matters) stay in the PMS: they have no property and no task. A ticket changed to In-house has its task removed, and one changed to Customer gets a task once it has a property. Older tickets without a type count as Customer when they have a unit, as on the Issues page. Each property has its own board there. Both sides stay the same, in both directions. The code is in `api/_pms-issues.js` (server), `src/services/pmsIssues.js` (TMS app), and the PMS's `src/lib/tms.js` and Issues page. The mapping is in `api/_lib/issueStatus.js`.

**Which board.** A ticket goes to the board of its property. The board is found by the PMS property ID (saved on the board as `pmsPropertyId`), then by the board's name (the property name, ignoring capitals). Every Customer ticket has a property: the PMS Raise form and Edit window require one for Customer tickets (In-house tickets have no Property field), chosen from the Maintenance boards (the `maintenanceBoards` action). Boards are never made automatically. A ticket with no property (an older one) or a property with no board is refused with the reason, which the PMS shows. It goes in on its next change once that's fixed (Edit the ticket's property, or make the board). When a ticket's property changes in the PMS, its task moves to that board, and moving a card to another property's board in the TMS changes the ticket's property. The task's ID is `issue-IS-0001`, so there is never more than one task for a ticket. Its labels are `PMS`, the ticket number and the unit. Its department is `procurement` when Procurement is tagged before Operations, otherwise `operation`.

**Status.** Column names can be changed freely. A column's place on the board decides what it means:

| PMS status | TMS column |
|---|---|
| Open | the first open column that doesn't count as completed (TODO) |
| In progress | any other open column that doesn't count as completed (DOING, or one you add, e.g. WAITING PARTS) |
| Completed | a column that counts as completed (DONE) |
| Deleted (Directors) | the task is **deleted** in the TMS, with its activity records and comments. The PMS keeps the ticket, marked deleted with its reason. The PMS waits for this before leaving the ticket and says if it failed. Cards left behind (tickets deleted before this, or a failed removal) are removed when anyone opens their Maintenance board, or tries to change the card |

"Not completed" in the PMS is a filter (Open + In progress), not a status. The PMS always shows its own status words (Open, In progress, Completed). The card's TMS column is saved on the ticket as `tmsStatus: { name, for }` and shown only when hovering over the status.

**PMS -> TMS.** After every change on the Issues page (raise, Mark in progress, Mark completed, tags, Edit title & description, Delete), the PMS sends `issue` with only the ticket number. The server reads the ticket from the PMS using the caller's own token, so the PMS rules decide who may see it, and makes or updates the task: title, description and column. A column is only changed when the ticket's status differs from what the card's column stands for.

**TMS -> PMS.** When a ticket's card is moved to another column, or its title or description is edited (task window, drag and drop, Main board, moving to another board, deleting a column), the TMS app writes the ticket in the PMS **first**, as the signed-in person. The browser keeps their PMS sign-in from login. The PMS rules (Draft 0.47) allow Directors and the roles tagged on the ticket, while it is Open or In progress. If the PMS refuses (not tagged, or the ticket is Completed and locked), the card isn't changed either. Renaming a column updates the name shown on its tickets. Assignees, dates, priority and the checklist stay in the TMS only.

**New task on a Maintenance board.** The task form adds the PMS "Raise a ticket" fields (`src/components/PmsTicketFields.vue`), and the button reads **Raise ticket**. It is always a **Customer** ticket, because only those belong in this workspace (In-house matters are raised in the PMS). The fields are: Unit (required: the units of the board's property, read from the PMS, or a typed code for roles that can't read units), Title, "What happened" (the description, required), the roles to tag (their own role is always tagged, Operations is added and can be removed, and at least one role is needed), and Drive links (company Google Drive only; file uploads stay in the PMS). On save, the ticket is raised in the PMS as that person (next IS number; property = the board's property), and the tagged roles are notified as the PMS does. Then the server makes the task on that board, in the column it was added to. Assignees, dates, priority and checklist are saved on the task only. If anything fails, the form stays open. **Deleting a ticket's card in the TMS deletes the ticket in the PMS too**, as the PMS's own Delete ticket does: marked deleted with a reason (asked for in the TMS), never removed. Only PMS Directors see Delete on a ticket's card, because the PMS rules only let Directors delete tickets. The PMS is changed first; if it refuses, the card stays.

**Setup.** 1) Deploy the TMS. 2) Publish the PMS `firestore.rules` Draft 0.47. 3) Deploy the PMS (`tms.js` and the Issues page). 4) Make sure the TMS workspace is named exactly `Maintenance` (or set `MAINTENANCE_WORKSPACE_ID`, with the same name kept), and that the people who move cards are members of it. Existing tickets get their task on their next change.

## Owner Leads (PMS Procurement > Owner Leads <-> the Owner Leads board)

The PMS Owner Leads pages read the board **Owner Leads** in the workspace **Business Development & Procurement** (both found by name, capitals and spaces ignored; a Super Private workspace is never used). The code is in `api/_pms-owner-leads.js` (server), `src/services/pmsOwnerLeads.js` (TMS app) and `api/_lib/ownerLeadStatus.js` (the mapping, shared).

| Column | Lead status in the PMS |
|---|---|
| New | `new`: not started in the PMS yet (no `pmsLink`) |
| In Progress | `progress` |
| Signed | `signed` |
| Live | `live` |
| Cancelled | `cancelled` (the PMS shows "Not proceeding") |

A card in any other column comes back with `status: null`. **Start listing** in the PMS makes NL-000n, calls `link` with `pmsLink { type: 'newOwnerListing', id: 'NL-000n' }` (Procurement may link a card of this board whatever its department; the person who starts it is added to Assigned to) and then `moveOwnerLead` to `progress`. The PMS moves the card with `moveOwnerLead` when the agreement is signed, at Mark as Live, and at Not proceeding / reopen; each move writes the activity line "Moved from the PMS by <name>". The PMS also polls `ownerLeads` every 30 to 60 seconds (as a backup, and for cards not linked yet).

**TMS -> PMS.** A card linked to a listing (`newOwnerListing:NL-000n`) that is moved to another column here (drag and drop, the status list in the task window, Move to board within the same board, deleting a column), renamed, or whose description is edited, is written to the PMS listing **first**, as the signed-in person (`src/services/pmsOwnerLeads.js`), like Maintenance tickets. The listing gets `status`, `signedAt` / `liveAt` (set on the way forward, removed on the way back, for the aging counter), `prevStatus` and `cancelledAt` / `cancelledBy` / `cancelledByUid` / `cancelReason` ("Moved to Cancelled in the task system") for Cancelled, `tmsColumn`, `tmsTitle`, `description`, and a history line. The PMS rules decide (Directors and Procurement move a listing, only Directors reopen a Cancelled one); if the PMS refuses, the card is not changed. A linked card can't go back to New, can't move to another board and can't be deleted (move it to Cancelled). Assignees, dates and the checklist stay in the TMS only. **PMS -> TMS:** when a listing's Description changes in the PMS, its next `update` carries `description` and the card's description is replaced (activity "description (from the PMS)"). The pure mapping is `leadChanges` in `api/_lib/ownerLeadStatus.js`. Renaming the board, the workspace or a column breaks the match: keep the names above.

## Aircon services (PMS Operations > Aircon Service -> the Aircon Services workspace)

Added 3 Dec 2026 (Khairul). The code is in `api/_pms-aircon.js` (PMS -> TMS) and `src/services/pmsAircon.js` (TMS -> PMS, the checklist only).

**TMS -> PMS (the checklist).** Saving an aircon card whose checklist changed writes the PMS **first**, as the signed-in person (like Maintenance tickets); if the PMS refuses, the card is not saved. Ticking aircons makes **one PMS service record** for the unit, dated today (Malaysia), with the ticked aircons, the person as the staff, and the note "From the task system". Adding an item adds an aircon with that name to the PMS unit (`airconList`, as "Edit aircons" there); ticked at the same time, it is in the new record too. Renaming an item renames that aircon. **Not allowed:** removing an aircon item (no bin on them; refused if tried), and unticking an aircon that already has a service (a Director deletes the record in the PMS). Names: up to 40 characters, no two the same, up to 20 aircons. The PMS rules decide who may (Directors, Operations, Maintenance; their own properties). After the save, the card is synced from the PMS again (all serviced: it goes to DONE). Other fields (assignees, dates, priority, comments) stay in the TMS only.

**What gets a card.** A unit with at least one aircon that is **Overdue** or **Due soon** (next service within 30 days), using the same sums as the PMS page (`src/lib/aircon.js` there, copied into `_pms-aircon.js`: keep both in step). A unit whose aircons were never serviced gets no card.

**Where.** The workspace named **Aircon Services** (capitals and spaces ignored), or `AIRCON_WORKSPACE_ID`. Each PMS property has its own board, found by `pmsPropertyId` or made the first time the property has a due unit (id `aircon-<propertyId>`, the property's name, columns TODO, DOING, DONE).

**The card.** One per unit per service round, id `aircon-<first 16 hex of sha1(unitId)>-<due date>`. PMS unit ids contain `_`, and a task id must not (activity records are `<taskId>_<slot>`), hence the hash. Cards made by the first version (ids with `_`, which could not be edited in the browser) are removed and made again on the next sync. Title "C-01-05: aircon service due 15 Dec 2026", due date = the earliest next service of its due aircons, labels `PMS`, `Aircon` and the unit code, department Maintenance (or Operations when there is none), no assignees. The description lists every aircon with its last and next service. The checklist has one line per aircon, ticked when the PMS has a service for it and its next one is more than 30 days away. While a unit has an open card, that card is updated (title, due date, checklist) rather than a new one made. Fields `airconPropertyId`, `airconUnitId`, `airconDue` and `pmsLink { type: 'aircon', id: <unitId> }` mark these cards.

**Columns.** New cards go to the first open column. When every aircon is ticked, the card goes to the done column. Cards people move to DOING (or a column they add) stay there. A card moved to done in the TMS while the PMS still has an aircon unserviced goes back to the first open column on the next sync. The checklist always follows the PMS: a change the PMS did not accept never reaches the card.

**When.** The PMS Aircon Service page sends `aircon` for each property with a due unit when the page is opened, and for the property of a service record after it is saved or deleted. The server reads the property, its units and its service records from the PMS with the caller's token (`documents:runQuery` on `propertyId`), so the PMS rules decide what they may see.

**Setup.** Deploy the TMS. Make sure the workspace is named exactly `Aircon Services` and the people who work the cards are members of it. No PMS rules change is needed.

## Environment variables (Vercel > Project > Settings > Environment Variables)

| Variable | Where | Value |
|---|---|---|
| `VITE_FIREBASE_*` | build | as before (this TMS project) |
| `VITE_PMS_API_KEY`, `VITE_PMS_AUTH_DOMAIN`, `VITE_PMS_PROJECT_ID`, `VITE_PMS_MESSAGING_SENDER_ID`, `VITE_PMS_APP_ID` | build | the PMS web config, already in `.env.example` (public, not a secret) |
| `TMS_SERVICE_ACCOUNT` | functions | the whole service account JSON of **this TMS project** (Firebase console > Project settings > Service accounts > Generate new private key), pasted as one value. **Never** in Git, chat or email. |
| `ALLOWED_ORIGINS` | functions | the PMS site address(es), comma separated, e.g. `https://<pms-domain>,http://localhost:5173`. The TMS's own address is always allowed. |
| `PMS_PROJECT_ID` | functions | optional, defaults to `widebed-pmsdashboard` |
| `MAINTENANCE_WORKSPACE_ID` | functions | optional: the ID of the Maintenance workspace. Without it, the workspace named `Maintenance` is used |
| `AIRCON_WORKSPACE_ID` | functions | optional: the ID of the Aircon Services workspace. Without it, the workspace named `Aircon Services` is used |

Redeploy after changing them. The `VITE_*` values are baked in at build time.

## What the TMS owner must do

1. Add the variables above in Vercel and redeploy.
2. Publish the new `firestore.rules` (Firestore > Rules). Browsers can no longer create `users` profiles; only `api/pms-login.js` does that.
3. Sign in with your PMS account, then in Firestore set `users/<your PMS uid>.role` to `super_admin` once. After that, use the **Staff** page.
4. Optional: turn off the **Email/Password** provider in this TMS project's Authentication. Sign-in now uses custom tokens, so it isn't needed.
5. Accounts made by the old self sign-up have different uids from the PMS ones. Their old tasks still point at the old uids, so reassign those tasks (or remove the old `users` docs) once people have signed in with their PMS accounts.
6. Vercel plan: the free Hobby plan is for non-commercial use only. A company system may need **Pro**.
7. Send the PMS team the endpoint address: `https://<tms-domain>/api/pms-task`.

## Tests

`npm test` runs `test/pms-api.test.js`. It drives both handlers against an in-memory Firestore and a fake PMS REST API, with no network or project needed.

## Branch Directors (24 Nov 2026)

The PMS role `branchDirector` (Branch Director) is a built-in role here (`PMS_ROLES`, `DIRECTOR_ROLES` in `api/_lib/pms.js`). They sign in as employees (not super admins) in the Directors' department (`director`, the same workspace as the Directors), and get the Directors' powers in the PMS functions: create tasks, Owner Leads read and move, delete Owner Leads cards and ticket cards, performance task reads, staff sync. The PMS limits what they see to their own branches; the TMS has no branches.
