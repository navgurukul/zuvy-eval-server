# Adaptive Assessment Redesign: Backend Work Breakdown

| | |
|---|---|
| **Service** | `zuvy-eval-server` (NestJS, Drizzle, Postgres, BullMQ) |
| **Design source** | *Adaptive Assessment Workflow Redesign.pdf*, 28 pages. Page numbers below (p1 to p28) refer to it. |
| **Prepared** | 2 December 2026. Updated 3 December 2026 with the decisions in section 0. |
| **Status** | BE-01 to BE-37 are built on the branch `feat/adaptive_redesign_backend`. BE-38 waits for the new frontend to go live. |
| **Size** | 38 tickets in 7 groups: 4 large, 21 medium, 13 small |

## How to use this document

- **Section 1** says what the redesign changes, in one table.
- **Section 2** describes the backend as it is today, so each ticket's "Today" line makes sense.
- **Section 3** maps every page and every button of the design to a ticket. If a button is not in that table, it was missed: say so.
- **Section 4** is rules that apply to every ticket.
- **Section 5** is the tickets, 38 of them in 7 groups. Each one can be copied into a tracker as it stands.
- **Section 6** is the build order.
- **Appendices** hold the formulas, the full data model, the route list, the open decisions and the work that belongs to other teams.

Each ticket has the same parts:

| Part | Meaning |
|---|---|
| **Design** | The page, and what the user sees or clicks |
| **Today** | What the eval server does now, with the file |
| **Build** | What to implement |
| **API** | The route and its request and response |
| **Data** | Tables and columns touched |
| **Done when** | Checks a reviewer or tester can run |

Sizes are rough: **S** is about a day, **M** is two to three days, **L** is about a week.

---

## 0. Decided during the build (3 December 2026)

These were settled after the tickets were written. The tickets below have been corrected to match; this table is the list of what changed.

| # | Decision | Tickets |
|---|---|---|
| 1 | **The Baseline has one set.** The first adaptive assessment in a module is the Baseline, and every student takes the same set. It has no common and unique split, no level signal, and its pool is exactly the table. Every later assessment in the module has six sets. The design shows six for the Baseline too; the product owner chose one. | BE-05, BE-07, BE-08, BE-11, BE-12, BE-27, A.1, A.8 |
| 2 | The assessment response carries `pool.setCount` and `pool.sets: [{ id, levelCode }]`, not a map keyed by level. A Baseline's one set has `levelCode: null`. | BE-14, C.4 |
| 3 | No background sweep. An attempt whose time is up is closed the next time anything reads it: the student's card, a start, a save, a submit, or a staff report. | BE-29 |
| 4 | `GET /questions/generation-requests/current` returns `{ "request": … }`, with `null` inside when there is nothing to show, so the body is always JSON. | BE-21 |
| 5 | `bloomsLevel` accepts the six Bloom levels in any case (`remember`, `understand`, `apply`, `analyze`, `evaluate`, `create`). The dialog offers the first four; the other two are accepted so a client that already sends them is not refused. | BE-20 |
| 6 | Topics are named by id. Propose takes `{ topicIds }`; the blueprint takes `{ distribution, levelSignal }` and each distribution row carries its `topicId`. The name is always read from the org's topic list. | BE-07, BE-09 |
| 7 | The migration runner keeps the two new tables in a list of their own. Its row-count guard and its list are unchanged. | BE-01 |
| 8 | Retry and "Generate the remaining N" are not held to the assessment's minimum a second time: they ask for what the first request asked. | BE-10, BE-22 |
| 9 | A request may ask for at most 500 questions and carry at most 8,000 characters of course content. | BE-20 |
| 10 | A request closed as stale is looked at again when one of its jobs ends later, so its state always follows what the bank holds. | BE-19 |
| 11 | A question a student has answered is never deleted, whatever became of its assessment. A refusal says which: `reason` is `in_assessment` or `has_student_answers`. Bulk delete also returns `notFound`. | BE-24 |
| 12 | Deleting a topic in use is refused with `409 TOPIC_IN_USE`. Renaming a topic to a name the org already has is refused with `409 TOPIC_EXISTS`. | BE-25 |
| 13 | **A scheduled assessment returns to draft when an edit makes its sets out of date** (a new questions-per-set, or a changed table or level signal after the pool was built). It was scheduled on the strength of sets that are no longer its own; left scheduled it would open with them and then be locked. The pool is built again and it is published again. Re-saving an unchanged table changes nothing. | BE-05, BE-09, BE-14 |
| 14 | Every edit of an assessment, and the build, reads it under a row lock, so two edits of one assessment (or an edit and a build) take turns. | BE-05, BE-09, BE-11, BE-13, BE-14 |
| 15 | The build checks every set against the table before storing it (`409 POOL_MIX_MISMATCH`), and two selected topics of one name are refused (`400 TOPIC_REPEATED`). | BE-07, BE-11 |
| 16 | A save after the deadline is refused but does not close the attempt until the 30-second allowance for a submit is over. A violation after the deadline is not counted. | BE-28, BE-29, BE-30 |
| 17 | Deleting an assessment first scores the attempts students started and never submitted. The grade pages close expired attempts of the module before working out a grade. | BE-17, BE-33, BE-34 |
| 18 | The result page shows each question's mark as it was recorded when the attempt was scored, so it always adds up to the score, also after an answer key is corrected. | BE-32 |
| 19 | Times in a request must carry their zone (`2026-10-10T10:00:00+05:30` or `…Z`). Times in a response of the new routes are ISO 8601 in UTC (`2026-10-10T04:30:00.000Z`). | Rule 5 |
| 20 | **The earlier `/ai-assessment` routes pass over assessments the wizard made**: they do not list, map, publish, start, submit or report on them, and `POST /ai-assessment` does not write over one that shares its chapter. `PUT /questions/:id/replace` works only inside the caller's org. It also refused the wizard's sets (`409 REPLACE_NOT_SUPPORTED`), in line with D13; decision 32 lifted that. | BE-15, BE-18, D13 |
| 21 | The badge is the caller's newest request that is generating, or finished and not dismissed. A dismissed request is passed over, so dismissing a newer one does not hide an older one still generating. The same request marks questions New. | BE-21, BE-23 |
| 22 | `totalGenerated` counts what arrived of what was asked for, cell by cell, so "23 of 28" always equals asked minus missing. Questions stored at another difficulty than asked carry the request id but are not in that number. | BE-19, BE-22 |
| 23 | A retry or "Generate the remaining N" goes ahead, without its link, when the assessment it began from has been deleted. | BE-21, BE-22 |
| 24 | An assessment of another org that holds a question (possible only from the earlier flow) counts toward its usage and keeps it from being deleted, but is not named. | BE-23, BE-24 |
| 25 | `GET /questions` filters by difficulty ignoring case and spaces, as the topic counts do. | BE-06, BE-23 |
| 26 | **The wizard's routes work only with assessments the wizard made**, the mirror of decision 20. An assessment of the earlier flow is not in the module's list, is not the one students are offered, cannot be opened, edited, started or deleted through `/adaptive-assessment`, and does not take the Baseline's place: the Baseline is the wizard's first assessment in the module. Without this, an earlier-flow assessment saved later hid a live wizard assessment from its students, and could be started through the new routes with no time limit. **What students did in an earlier assessment still counts toward their module grade.** Showing earlier assessments in the new list is part of BE-38. | BE-05, BE-15, BE-16, BE-26, BE-27, BE-38 |
| 27 | An assessment is locked for editing by reading its own table alone (`SELECT … FOR UPDATE`), then its bootcamp. Postgres refuses `FOR UPDATE OF` a schema-qualified table and a plain `FOR UPDATE` across an outer join. | BE-05, BE-09, BE-11, BE-13, BE-14 |
| 28 | **The database is reached over a connection pool** (`src/db/drizzle.provider.ts`), so each transaction has a connection of its own and the locks the code takes make overlapping requests wait their turn. `DB_POOL_MAX` sets the most connections one server holds (default 10). Inside a transaction, code reads and writes through the transaction's handle only; a test fails if a transaction uses `this.db`. The earlier submit, the earlier model-marked submit and the earlier mapping were changed to keep to that. See D18. | All |
| 29 | **The services are tested against a real Postgres**: `npm run test:engine`. By default the engine is PGlite, Postgres running inside the test process, which connects to nothing. With `ENGINE_TEST_DATABASE_URL` set to an empty, throwaway database the same tests run over a four-connection pool and the tests of overlapping requests run too. A database that already holds the app's schema is refused. | All |
| 30 | **An adaptive assessment needs no other chapter** (product owner, 10 December 2026). The design's page 1 asked for a Quiz, Coding Problem or Assessment chapter in the module before one could be created; that requirement is gone, and any module can have one. Counting graded chapters toward a student's level is optional for every assessment: with none counted, **every student gets Set C**, already the rule for a student with no results. All six sets are still built. The eligibility route stays for `wouldBeBaseline`, and always answers `eligible: true` with no requirements. `MODULE_NOT_ELIGIBLE` is no longer returned. | BE-04, BE-05, BE-08, BE-09, BE-11, BE-27 |
| 31 | **Explanations in the redesign** (product owner, 16 December 2026). `GET /adaptive-assessment/student/assessments/:id/questions/:questionId/explanation` returns `{ questionId, explanation, cached }`, the earlier route's shape, for a question of the student's own set, **as soon as the student has submitted**, even while the assessment is open. The result's `correctOption` still waits for the end; the explanation names the correct option at once, by that choice. Both routes share one explanation service and cache, so a question is explained, and paid for, once, and students asking about the same question at the same moment share one model call. | BE-32 |
| 32 | **Replacing a question in a set the wizard built** (product owner, 17 December 2026; reverses D13). `PUT /questions/:id/replace` works on a wizard assessment's sets until it goes live; then it is refused with `409 ASSESSMENT_LIVE_LOCKED`, like every other edit. The replacement must have the same topic and difficulty as the question it replaces, so every set keeps the table's mix (`400 REPLACEMENT_MISMATCH`, with `details.topicName` and `details.difficulty`), and must be in no set of the assessment yet (`400`). A common question is replaced in every set, a set's own question in that set only. The swap reads the assessment under the row lock of decision 14, so it and a build take turns. `GET /questions/replace` leaves out the questions of every set of the assessment, not only the set asked about, so it offers only what the replace accepts. The pool stays built and a scheduled assessment stays scheduled: the sets still match the table. `REPLACE_NOT_SUPPORTED` is no longer returned. Request and response shapes are unchanged. | BE-12, BE-15, D13 |

---

## 1. What the redesign changes

| # | Today | New design |
|---|---|---|
| 1 | One assessment per chapter. Saving again overwrites it. | Many adaptive assessments per module. Students see only the most recently saved one. Older ones are kept for reports. |
| 2 | "Baseline" is the first assessment in the **bootcamp** and gets one set. | "Baseline" is the first adaptive assessment in the **module**. The tag is admin-only. It has **one set**, which every student takes (decision 1 in section 0; the design shows six). Every later assessment has six. |
| 3 | The instructor picks topics and a total. The server decides the mix. | A six-step wizard. The instructor edits a **topic × difficulty** table per set. The server proposes one, checks it against the bank, and reports exactly what is short. |
| 4 | Each level's set has its own difficulty mix (A+ is 75% hard, E is 80% easy). | Every set has the **same** topic and difficulty mix. Sets differ in which questions they hold. |
| 5 | Sets are built by vector search on topic, not limited to the org. | Sets are built from the org's own bank by topic and difficulty, so the counts shown are the counts used. |
| 6 | Too few questions gives an error. Generation is a separate, unrelated action. | **"Generate missing questions"** opens AI generation pre-filled with the shortage and brings the instructor back to the saved draft. |
| 7 | A generation request is a set of queue jobs. Nothing records what was asked or what came back. | A generation request is tracked: generating, completed, completed with gaps, failed. A badge shows it on every admin page, with retry and "generate the remaining N". |
| 8 | A student's level comes from their last adaptive assessment in the bootcamp. | A student's level comes from their results in chosen graded chapters of **this module**, weighted to 100%. No results means Set C. |
| 9 | No pass mark, no time limit, no proctoring. | **Settings:** passing %, time limit, copy-paste and tab-change tracking, auto-submit after N violations. |
| 10 | Publish and schedule store whatever times are sent. End time optional. | **Publish:** publish now, schedule (start and end required) or save as draft. The server re-checks the schedule on click. Editing locks once live. |
| 11 | No delete for assessments. Deleting a bank question removes it from sets and deletes students' answers. | Assessments are soft-deleted; grades and attempts are kept. A question in use cannot be deleted. |
| 12 | The student fetches questions and submits once. Nothing is stored until then. | Start, countdown, save each answer, violations, auto-submit, pass or fail, and five clear states. |
| 13 | No module-level grade. | A module grade per student, for staff (a table) and for the student (a card). |
| 14 | No per-attempt report. | A submissions list and a per-student page with the proctoring log. |

---

## 2. The backend today, in brief

**What it does.** Staff generate MCQs with AI into a question bank. An "AI assessment" is created for a chapter, questions are mapped into sets, it is published, students take it, and the score becomes a level (A+ to E) that picks the set for their next assessment.

**Routes that exist**

| Area | Routes | File |
|---|---|---|
| Assessment | `POST /ai-assessment` (create or overwrite for a chapter), `GET /ai-assessment`, `POST /ai-assessment/map-questions`, `GET /ai-assessment/:id/question-sets`, `POST /ai-assessment/:id/draft`, `/schedule`, `/publish`, `GET /ai-assessment/time-status` | `src/ai-assessment/ai-assessment.controller.ts` |
| Student | `GET /ai-assessment/by/studentId`, `GET /ai-assessment/:id/my-questions`, `POST /ai-assessment/submit-score`, `GET /ai-assessment/result`, `POST /ai-assessment/questions/explain` | same |
| Question bank | `POST /questions/generate`, `POST /questions`, `GET /questions`, `GET /questions/:id`, `PATCH /questions/:id`, `DELETE /questions/:id`, `GET /questions/replace`, `PUT /questions/:id/replace` | `src/questions/questions.controller.ts` |
| Topics | `POST /topic`, `GET /topic`, `GET /topic/with-difficulty-levels`, `PATCH /topic/:id`, `DELETE /topic/:id`, `POST /topic/:id/subtopics` | `src/topic/topic.controller.ts` |
| Levels | CRUD and seed for the A+ to E bands | `src/level/` |

**Tables that exist**

| Table | Holds |
|---|---|
| `ai_assessment` | One row per assessment: bootcamp, chapter, module, title, objective, expected outcomes, pool topics, total questions, status (`draft`, `scheduled`, `published`), start, end |
| `ai_assessment_question_sets` | The sets of an assessment: index, label, level code |
| `ai_assessment_questions` | Which question is in which set, `is_common`, position |
| `student_assessment` | One row per student and assessment: the set assigned, status 0 or 1 |
| `student_answers` | One row per student, assessment and question, written at submit |
| `student_level_relation` | The level a student earned in an assessment |
| `zuvy_questions` | The bank: org, topic, difficulty, options, correct option, level tag |
| `topic` | Topics per org |
| `levels` | The grade bands |
| `question_index_outbox` | Questions waiting to be indexed for similarity search |

**How it behaves today**

- **Create:** `POST /ai-assessment` looks for an assessment on the same chapter and updates it. A second assessment for a chapter cannot exist. Every enrolled student gets a `student_assessment` row at creation. (`ai-assessment.crud.service.ts`)
- **Map:** `POST /ai-assessment/map-questions` embeds the assessment's text, searches the vector index by topic, and builds sets. The first assessment in a bootcamp gets one "BASELINE" set. Later ones get six sets, created E first, each with its own difficulty quotas. (`ai-assessment.mapping.*`)
- **Publish / schedule:** store the times and assign a set to every student from their last level, C when they have none. (`ai-assessment.crud.service.ts`)
- **Student:** `my-questions` returns the set's questions. `submit-score` scores what the client sends, stores the answers and a level. (`ai-assessment.service.ts`)
- **Generation:** `POST /questions/generate` splits the request into queue jobs. The worker plans coverage, generates, checks for duplicates and wrong answers, tops up when short, and stores questions. A websocket event `questions:ready` fires when questions are indexed. The request itself is not stored anywhere. (`questions.service.ts`, `questions.processor.ts`)
- **No role checks on `dev`:** any signed-in user can call staff routes. A fix is on a branch (see BE-37).

**Not in the backend at all today:** eligibility check, wizard drafts, the distribution table, shortage reporting, the link from a shortage to generation, generation request tracking, level signal from module chapters, pass mark, time limit, proctoring, violations, attempt start time, saved answers, auto-submit, soft delete, list with "current" and "hidden", module grades, submissions report, question usage count, guarded delete, bulk delete.

---

## 3. Design coverage: every page and button

| Page | Screen | Control or content | Ticket |
|---|---|---|---|
| p1 | Cannot create yet | The two requirements and their reasons | BE-04 |
| p1 | | **Add a Quiz chapter**, **Edit Module Assessment** | Zuvy app navigation (Appendix E) |
| p2 | Step 1 Details | "Not created yet" badge, Baseline banner | BE-04, BE-05 |
| p2 | | Assessment Name, Objective, Expected Outcome, MCQs per Set | BE-05 |
| p2 | | **Cancel**, **Next: Topics & Level signal** | BE-05 |
| p3 | Step 2 Topics & Level signal | Topic chips with counts | BE-06 |
| p3 | | **Manage topics** | BE-25 |
| p3 | | Shortage box "Not enough questions to build 6 sets — 28 short" | BE-07 |
| p3 | | **Generate missing questions** | BE-10 |
| p3 | | Distribution table, **−** and **+**, "needs N · has M", "Enough / N short", "Total per set 20 / 20" | BE-07 |
| p3 | | **Reset to proposed** | BE-07 |
| p3 | | Level signal: chapter checkboxes, % inputs, "Total 100%" | BE-08 |
| p3 | | **Back** | BE-09 |
| p3 | | **Generate Assessment** (disabled while short) | BE-09, BE-11 |
| p4 | Step 2 after generation | Toast "Questions generated" | BE-21 |
| p4 | | Banner "Your draft was restored, and the shortage is covered" | BE-09, BE-10 |
| p4 | | New topic "Async Iterators 0" in the chips | BE-25 |
| p5 | Step 3 Build pool | Three progress lines, progress bar | BE-11 |
| p5 | | **Review sets** | BE-12 |
| p6 | Step 4 Review | "Assessment #15", "Baseline" | BE-05, BE-12 |
| p6 | | Tiles: Sets, Questions per set, Common / Unique, Mix per set | BE-12 |
| p6 | | Set tabs A+ to E; "Set # 61"; set description | BE-12 |
| p6 | | Common questions, Unique questions, Answer, **Show N more** | BE-12 |
| p6 | | **Back**, **Next: Settings** | BE-12 |
| p7 | Step 5 Settings | Passing % | BE-13 |
| p7 | | Time limit: Hour, Minute | BE-13 |
| p7 | | **Copy Paste** toggle, **Tab Change** toggle, Auto-submit after N violations | BE-13 |
| p7 | | **Back**, **Next: Publish** | BE-13 |
| p8 | Step 6 Publish | Tabs **Publish Now**, **Schedule for Future**, **Save as Draft** | BE-14 |
| p8 | | Start and End date and time, "Add an end date and time to schedule" | BE-14 |
| p8 | | **Cancel**, **Schedule Assessment**, "checked again when you click" | BE-14 |
| p9 | Assessment page | Badges, Draft — Scheduled — Published line, "What students see" | BE-15 |
| p9 | | Schedule card, Assessment card | BE-15 |
| p9 | | **View sets** | BE-12 |
| p9 | | **Change schedule** | BE-15 |
| p9 | | **All adaptive assessments in this module →** | BE-16 |
| p10 | List | **+ New adaptive assessment** | BE-05 |
| p10 | | Banner "Riya Sharma saved another version 2 minutes after yours" | BE-16 |
| p10 | | Columns Assessment, Status, Students, Saved, Actions | BE-16 |
| p10 | | "Current — visible to students", "Hidden from students", "Ended — results kept" | BE-16 |
| p10 | | **Open** | BE-15 |
| p10 | | **Submissions** | BE-35 |
| p10 | | Delete (bin) | BE-17 |
| p11 | Delete dialog | Attempt count, confirmation checkbox, Baseline note, **Cancel**, **Delete assessment** | BE-17 |
| p12 | Module grades | Student, Module grade, Current level, Graded from, "Assessment deleted" | BE-33 |
| p12 | | Toast "42 module grades were kept" | BE-17 |
| p13 | Submission | Score, Result, Started, Submitted, "Auto-submitted after 3 violations" | BE-36 |
| p13 | | Proctoring log | BE-30, BE-36 |
| p14 | Super admin error | **Try again**, **Go to All Organizations** | BE-18 |
| p15, p16 | Generation badge | Four states | BE-19, BE-21 |
| p15 | | Close (×), **Go back to Assessment Generation**, **See what's missing**, **Retry** | BE-21, BE-22 |
| p17 | Question Bank | **Manage Topics**, **+ Create MCQ** | BE-25, BE-20 |
| p17 | | Filters All Topics, All Difficulties; **Show Zuvy Eval Questions**; Items Per Page | BE-23 |
| p17 | | Columns Domain Name, Question Name, Topic, Difficulty, **Usage**, Actions | BE-23 |
| p17 | | View (eye), delete (bin, greyed when in use) | BE-23, BE-24 |
| p17 | | **Delete MCQs (3)** and its result toast | BE-24 |
| p17 | | "Live" badge while generating | BE-21 |
| p18 | Generate with AI, gap mode | Banner "Filling the gap for …" | BE-10 |
| p18 | | Topic chips, "Add another topic…", **+ Add topic** | BE-20, BE-25 |
| p18 | | Counts with locked minimums | BE-10, BE-20 |
| p18 | | Cognitive Level, Context, Learning Objective | BE-20 |
| p18 | | **Cancel**, **Generate 28 Questions** | BE-20 |
| p18, p19 | | Tabs **One at a time**, **Bulk upload** | Decision D16 |
| p19 | Generate with AI, normal | Topic, Subtopic, Easy / Medium / Hard counts, **Generate 10 Questions** | BE-20 |
| p20 | Bank after generation | Banner "The shortage for … is covered", **Go back to Assessment Generation** | BE-10, BE-22 |
| p20 | | **New** tag on new questions | BE-23 |
| p21 | Bank with gaps | "Generated 23 of the 28 questions you asked for", per-line gaps | BE-22 |
| p21 | | **Generate the remaining 5**, **Go back to Assessment Generation** | BE-22 |
| p22 | Manage Topics | Topic chips, **New** tag, **+ Add New Topic** | BE-25 |
| p23 | Student: scheduled | Opens, Ends, tiles, **Start Assessment** disabled | BE-26 |
| p24 | Student: open | "Closes in 3 days 8 hours", proctoring notice, **Start Assessment** | BE-26, BE-27 |
| p25 | Student: attempt | Countdown, **Submit** | BE-29, BE-31 |
| p25 | | "Tab switch detected — 1 of 3" | BE-30 |
| p25 | | Question, options, **Previous**, **Save & Next**, navigator | BE-27, BE-28 |
| p26 | Student: completed | Submit time, score, "Passed · pass mark 60%", **View answers** | BE-31, BE-32 |
| p27 | Student: ended | "It closed on … and you didn't attempt it" | BE-26 |
| p28 | Student: module grade | Grade, sources, "removed by your instructor" notice | BE-34 |

---

## 4. Rules for every ticket

1. **New route prefix.** The redesigned flow lives under `/adaptive-assessment`. Existing `/ai-assessment` routes keep working unchanged until the new frontend replaces the old one (BE-38).
2. **Roles.** Every staff route requires a staff role (`super_admin`, `admin`, `instructor`, `ops` in the token's `rolesList`). Student routes act only on the caller's own data.
3. **Org scope.** A staff user reaches only modules whose bootcamp belongs to their org. A super admin names the org with `?orgId=`.
4. **Errors carry a code.** Every refusal returns `{ statusCode, code, message, details? }`. The codes are listed in Appendix C.
5. **Times** are ISO 8601 with an offset, stored as `timestamptz`. The frontend shows IST.
6. **Schema changes only add.** New columns are nullable or have a default. New tables only. No existing column is dropped, renamed or retyped, and no existing row changes.
7. **Validate input in the server.** The app has no global validation pipe today, so each new controller turns validation on for itself.
8. **Tests.** Every rule in a ticket's "Done when" has a unit test. No test connects to a database.
9. **Ids on screen are database ids.** "Assessment #15" is `ai_assessment.id`. "Set # 61" is `ai_assessment_question_sets.id`. Set ids and the Baseline tag are never sent to students.

---

## 5. Tickets

### Ticket index

| ID | Ticket | Type | Size | Depends on |
|---|---|---|---|---|
| | **Group A: Foundation** | | | |
| BE-01 | Database changes and migration | New | M | D2 |
| BE-02 | New module, guards and error format | New | S | BE-37 |
| BE-03 | Read Zuvy's module data | New | M | |
| | **Group B: The create wizard** | | | |
| BE-04 | Eligibility check | New | S | BE-02, BE-03 |
| BE-05 | Create a draft: Details step and Baseline tag | Change | M | BE-01, BE-02, BE-04 |
| BE-06 | Topics with counts for the picker | Change | S | BE-02 |
| BE-07 | Question distribution: propose, check, shortage | New | M | BE-05, BE-06 |
| BE-08 | Level signal: chapters and weights | New | M | BE-03, BE-05 |
| BE-09 | Save and restore the draft | New | M | BE-07, BE-08 |
| BE-10 | From a shortage to AI generation and back | New | M | BE-07, BE-09, BE-19, BE-20 |
| BE-11 | Build the pool ("Generate Assessment") | Change | L | BE-09 |
| BE-12 | Review the sets | Change | S | BE-11 |
| BE-13 | Settings: pass mark, time limit, proctoring | New | S | BE-05 |
| BE-14 | Publish: now, schedule, or save as draft | Change | M | BE-11, BE-13 |
| | **Group C: Managing assessments** | | | |
| BE-15 | Assessment page, change schedule, live lock | New | M | BE-14 |
| BE-16 | List in a module, and which one is current | New | M | BE-14 |
| BE-17 | Delete an assessment (soft delete) | New | M | BE-16 |
| BE-18 | Org context and the super admin error screen | Change | S | BE-02 |
| | **Group D: AI generation and the question bank** | | | |
| BE-19 | Track every generation request | New | L | BE-01 |
| BE-20 | "Generate with AI": the request | Change | M | BE-19 |
| BE-21 | Generation badge: current, dismiss, retry | New | M | BE-19 |
| BE-22 | Gaps and "Generate the remaining N" | New | M | BE-19, BE-21 |
| BE-23 | Question Bank list: usage and "New" | Change | S | BE-19 |
| BE-24 | Delete questions safely, one or many | Change | M | BE-23 |
| BE-25 | Topics: one list, created from anywhere | Change | S | D6 |
| | **Group E: The student** | | | |
| BE-26 | The student's state card | New | M | BE-14, BE-16 |
| BE-27 | Start an attempt and choose the set | New | L | BE-03, BE-11, BE-26 |
| BE-28 | Save answers and resume | New | M | BE-27 |
| BE-29 | The timer and automatic submission | New | M | BE-28, BE-31 |
| BE-30 | Proctoring violations | New | M | BE-13, BE-27, BE-31 |
| BE-31 | Submit, score, pass or fail | Change | M | BE-28 |
| BE-32 | Result and "View answers" | Change | S | BE-31 |
| | **Group F: Reports** | | | |
| BE-33 | Module grades for staff | New | L | BE-03, BE-17, D4 |
| BE-34 | The student's own module grade | New | S | BE-33 |
| BE-35 | Submissions list | New | S | BE-31 |
| BE-36 | One student's submission, with proctoring log | New | S | BE-30, BE-35 |
| | **Group G: Housekeeping** | | | |
| BE-37 | Merge the three fixes already written | Merge | S | |
| BE-38 | Switch over and clean up | Change | M | all, and the new frontend |

### Group A: Foundation

### BE-01 · Database changes and migration

| | |
|---|---|
| **Type** | New · **Size** M · **Depends on** decision D2 |

**Design:** needed by nearly every page.

**Today:** the tables in section 2. The migration runner (`scripts/apply-eval-migrations.js`) accepts only `ALTER COLUMN … DROP NOT NULL` after migration `001`. Earlier column additions were run by hand from SQL files.

**Build**

- Migration `migrations/003_adaptive_redesign.sql` with every column and table in Appendix B, using `ADD COLUMN IF NOT EXISTS` and `CREATE TABLE IF NOT EXISTS`.
- Teach the runner those two statement forms, for eval tables only. Its row-count guard stays exactly as it is. The two new tables go in a list of their own, apart from the guard's.
- Update the Drizzle schema files to match.

**Data:** `ai_assessment` (+16 columns), `student_assessment` (+10), `zuvy_questions` (+1), new `question_generation_requests`, new `ai_assessment_violations`.

**Done when**

- [ ] The migration applies to a database that has data, and no table's row count changes.
- [ ] It can run twice without error.
- [ ] Existing routes behave the same before and after it.
- [ ] `main` and `stage_template` both work through the `__SCHEMA__` placeholder.

---

### BE-02 · New module, guards and error format

| | |
|---|---|
| **Type** | New · **Size** S · **Depends on** BE-37 |

**Design:** p14 for the error screen; all pages for access.

**Today:** one controller per area, a JWT check only on `dev`, errors as free text.

**Build**

- A Nest module `src/adaptive-assessment/` with a staff controller and a student controller under `/adaptive-assessment`.
- The staff role guard on every staff route.
- A helper that loads an assessment or module and refuses when it is not in the caller's org.
- One way to throw an error with a `code` (Appendix C).
- Validation turned on for these controllers.

**Done when**

- [ ] A student token gets `403` on every staff route.
- [ ] A staff user from another org gets `403 ORG_MISMATCH`, not the data.
- [ ] A body with a wrong type gets `400` with the field named, never a `500`.

---

### BE-03 · Read Zuvy's module data

| | |
|---|---|
| **Type** | New · **Size** M · **Depends on** nothing |

**Design:** p1 (eligibility), p3 (level signal), p12 and p28 (grades).

**Today:** the eval server declares only the `id` and `title` of `zuvy_module_chapter`. To learn a chapter's tags it calls Zuvy over HTTP (`topic.service.ts`). It has no way to read chapter types or results.

**Build**

A read-only service over the shared database. It never writes to a Zuvy table. Table and column names are in Appendix A.10.

- `chaptersOfModule(moduleId)`: id, title, type, order, and whether each counts as graded.
- `resultsFor(chapterIds, studentIds)`: each student's percentage per chapter, or "no result".
- `studentsOfBootcamp(bootcampId)`: id, name, email.
- `moduleInfo(moduleId)`: name, bootcamp, org.

**Done when**

- [ ] A quiz chapter's percentage equals what Zuvy's own quiz report shows for the same student.
- [ ] A coding chapter is 100 with an accepted submission, 0 with only failed ones, "no result" with none.
- [ ] An assessment chapter uses the student's latest active, submitted attempt.
- [ ] An assessment with only open-ended questions is reported as not graded.

---

### Group B: The create wizard

### BE-04 · Eligibility check

| | |
|---|---|
| **Type** | New · **Size** S · **Depends on** BE-02, BE-03 |

**Design (p1, p2):** "You can't create an adaptive assessment in this module yet." The module must meet any one of: a Quiz or Coding Problem chapter; or an Assessment chapter with at least one MCQ or coding problem. The page names the assessment that fails: "'Module Assessment' only has open-ended questions, so it doesn't count." On p2 a banner says whether the new assessment will be the Baseline.

**Today:** nothing. An assessment can be created in any module.

> **Changed by decision 30 (10 December 2026):** the requirement below was removed. An assessment can be created in any module. The route stays and always answers `"eligible": true` with `"requirements": []`; it is still what says `wouldBeBaseline`. The response and the first, second, third and fifth checks under "Done when" describe the rule as first built.

**API:** `GET /adaptive-assessment/modules/:moduleId/eligibility`

```json
{
  "moduleId": 896,
  "moduleName": "JavaScript Fundamentals",
  "eligible": false,
  "wouldBeBaseline": true,
  "requirements": [
    { "key": "quiz_or_coding_chapter", "met": false, "chapters": [] },
    {
      "key": "assessment_with_mcq_or_coding",
      "met": false,
      "chapters": [
        { "chapterId": 6701, "title": "Module Assessment",
          "hasMcq": false, "hasCoding": false, "onlyOpenEnded": true }
      ]
    }
  ]
}
```

**Done when**

- [ ] A module with one quiz chapter that has questions is eligible.
- [ ] A quiz chapter with no questions does not count.
- [ ] An assessment chapter with only open-ended questions does not count and is returned with `onlyOpenEnded: true`.
- [ ] `wouldBeBaseline` is true only when the module has no adaptive assessment that is not deleted.
- [ ] Creating an assessment in a module that is not eligible is refused with `MODULE_NOT_ELIGIBLE`.

---

### BE-05 · Create a draft: the Details step and the Baseline tag

| | |
|---|---|
| **Type** | Change · **Size** M · **Depends on** BE-01, BE-02, BE-04 |

**Design (p2, p10):** fields Assessment Name, Objective, Expected Outcome, MCQs per Assessment / Set, all required. "Each of the 6 sets gets this many questions — 40% common, 60% unique." **Next: Topics & Level signal** saves. **+ New adaptive assessment** on the list starts another one.

**Today:** `POST /ai-assessment` overwrites the chapter's existing assessment (`ai-assessment.crud.service.ts`, `create`). Baseline is worked out later, per bootcamp, when mapping.

**Build**

- Always create a new row. Never overwrite.
- Set `is_baseline` when the module has no other adaptive assessment that is not deleted. A Baseline is built as one set (Appendix A.8).
- Record `created_by`. Start at `wizard_step = 1`, `pool_status = 'not_built'`, `status = 'draft'`.
- Do **not** create `student_assessment` rows for every student. Rows are created when a student starts (BE-27).
- `PATCH` to edit the four fields while it is a draft. Changing the questions per set marks a built pool `stale`.

**API**

- `POST /adaptive-assessment/assessments` with `{ bootcampId, moduleId, chapterId, title, objective, expectedOutcomes, questionsPerSet }`
- `PATCH /adaptive-assessment/assessments/:id/details`
- `GET /adaptive-assessment/assessments/:id` returns the whole assessment (shape in Appendix C)

**Data:** `ai_assessment.is_baseline`, `created_by`, `wizard_step`, `pool_status`.

**Done when**

- [ ] Two creates for the same chapter give two assessments with different ids.
- [ ] The first assessment in a module is the Baseline; the second is not.
- [ ] After the Baseline is deleted, the next one created is the Baseline again only if no other remains.
- [ ] `questionsPerSet` must be a whole number of at least 5; text over 255 characters is refused with the field named.
- [ ] The Baseline flag is in staff responses and in no student response.

---

### BE-06 · Topics with counts for the picker

| | |
|---|---|
| **Type** | Change · **Size** S · **Depends on** BE-02 |

**Design (p3, p4):** chips such as "Functions & Closures 47". "Same topic list as Question Bank. Counts include only your organization's questions." A topic with 0 questions can be selected.

**Today:** `GET /topic/with-difficulty-levels` already returns each of the org's topics with `easy`, `medium`, `hard` counts (`topic.service.ts`, `getAllTopicsWithDifficultyLevels`).

**Build**

- Add `total` and `createdAt` to each topic in that response.
- Make sure a topic with no questions is returned with zeros.

**Done when**

- [ ] Counts match `GET /questions` filtered by that topic and difficulty.
- [ ] Another org's questions are never counted.
- [ ] A topic created a moment ago appears with a count of 0.

---

### BE-07 · Question distribution: propose, check, shortage

| | |
|---|---|
| **Type** | New · **Size** M · **Depends on** BE-05, BE-06 |

**Design (p3, p4)**

- A table Topic | Easy | Medium | Hard | Per set, with **−** and **+** on every cell.
- Under each cell: "needs 13 · has 9". On each row: "Enough" or "8 short". Footer: "Total per set 20 / 20".
- "Per set: 8 common (shared by all 6 sets) + 12 unique. For each topic and difficulty, the pool needs common + 6 × unique — 80 questions in total."
- A red box when short: "Not enough questions to build 6 sets — 28 short. The pool needs 80 questions. Here's exactly what's missing:" with one line per topic and difficulty.
- **Reset to proposed**: "Proposed from availability."

**Today:** nothing. The instructor gives only a total; mapping fails with "No questions found" when it cannot fill the sets.

**Build**

- **Done already:** the arithmetic, in `src/adaptive-assessment/pool-plan.util.ts`, with tests that reproduce every number on p3, p4 and p18. Formulas are in Appendix A.
- **To do:** the two routes below, reading the bank's counts for the org.
- For a Baseline the check is for one set: nothing is common, and each cell needs exactly its count in the table.

**API**

- `POST /adaptive-assessment/assessments/:id/distribution/propose` with `{ topicIds: [1, 2, 3] }` returns a table and its check. Names are read from the org's topic list.
- `POST /adaptive-assessment/assessments/:id/distribution/check` with `{ distribution }` returns the check without saving.

```json
{
  "questionsPerSet": 20, "totalPerSet": 20, "totalMatches": true,
  "common": 8, "unique": 12, "poolSize": 80,
  "mixPerSet": { "easy": 6, "medium": 9, "hard": 5 },
  "topics": [
    { "topicId": 2, "topicName": "Async/Await & Promises", "perSet": 7,
      "status": "short", "short": 8,
      "cells": {
        "easy":   { "perSet": 2, "needs": 7,  "has": 10, "short": 0 },
        "medium": { "perSet": 3, "needs": 13, "has": 9,  "short": 4 },
        "hard":   { "perSet": 2, "needs": 7,  "has": 3,  "short": 4 }
      } }
  ],
  "shortages": [
    { "topicName": "Async/Await & Promises", "difficulty": "medium",
      "needs": 13, "has": 9, "short": 4 }
  ],
  "totalShort": 28,
  "canBuild": false
}
```

**Done when**

- [ ] For the p3 example the response says needs 7 / 19 / 7, 7 / 13 / 7, 7 / 7 / 6, pool 80, 28 short.
- [ ] For the p4 example every topic is "enough" and `canBuild` is true.
- [ ] The proposal for the p3 bank is 2-4-2, 2-3-2, 2-2-1.
- [ ] A table that does not add up to the questions per set returns `totalMatches: false` and `canBuild: false`.
- [ ] `has` counts only the caller's org.

---

### BE-08 · Level signal: which chapters count, and their weights

| | |
|---|---|
| **Type** | New · **Size** M · **Depends on** BE-03, BE-05 |

**Design (p3):** "Each student gets one of the 6 sets (A+, A, B, C, D, E) from their results in this module. Students with no results in this module get Set C." "Count these chapters toward a student's level. We've selected the latest 3 graded chapters in this module. Weightage must add up to 100%." Rows: a checkbox, the chapter name, its type (Assessment, Coding Problem, Quiz), a % box. Example 50 / 30 / 20. "Total 100%".

**Today:** a student's level is their latest row in `student_level_relation` for the bootcamp, which only an earlier adaptive assessment writes (`ai-assessment.crud.service.ts`, `resolveStudentLevel`). Nothing is configurable.

**Build**

- A route listing the module's graded chapters, latest first, with the latest three selected and weighted 50 / 30 / 20 (two chapters: 60 / 40; one: 100).
- Validation when saved (in BE-09): no chapter at all (decision 30: every student then gets Set C), or chapters that are each a graded chapter of this module, each with a weight that is a whole number from 1 to 100, total exactly 100, no chapter twice.
- A Baseline needs no level signal: with one set there is nothing to choose between.

**API:** `GET /adaptive-assessment/modules/:moduleId/graded-chapters`

```json
{
  "chapters": [
    { "chapterId": 6701, "title": "Module Assessment", "type": "assessment",
      "order": 4, "selected": true, "weightage": 50 },
    { "chapterId": 6690, "title": "Promises Coding Challenge", "type": "coding_problem",
      "order": 3, "selected": true, "weightage": 30 },
    { "chapterId": 6688, "title": "Closures Quiz", "type": "quiz",
      "order": 2, "selected": true, "weightage": 20 }
  ]
}
```

**Done when**

- [ ] Only chapters that pass the eligibility tests are listed.
- [ ] With five graded chapters the latest three by position are selected.
- [ ] Weights adding up to 80 are refused: "Weightage must add up to 100%. It adds up to 80%."
- [ ] A chapter from another module is refused.

---

### BE-09 · Save and restore the draft

| | |
|---|---|
| **Type** | New · **Size** M · **Depends on** BE-07, BE-08 |

**Design (p3, p4):** "Your progress here is saved. You'll come straight back after generating." After returning: "Your draft was restored … Kept as you left it: name, objective, expected outcome, 20 MCQs per set, and your distribution edits." **Back** returns to step 1 without losing step 2.

**Today:** only `pool_topics` (a list of topic ids and names) is stored on the assessment.

**Build**

- One route that saves the selected topics, the distribution table and the level signal, and returns the check from BE-07.
- Saving is allowed with a shortage and with a total that does not match, so nothing typed is lost. Only the build (BE-11) is strict.
- Saving after the pool was built marks it `stale`.
- `wizard_step` records the furthest step reached, so reopening goes to the right step.

**API:** `PUT /adaptive-assessment/assessments/:id/blueprint` with `{ distribution, levelSignal }`. Each distribution row is `{ topicId, easy, medium, hard }`, so the rows are the selected topics. `levelSignal` is left out for a Baseline.

**Data:** `ai_assessment.pool_topics` (existing), `question_distribution`, `level_signal`, `wizard_step`, `pool_status`.

**Done when**

- [ ] Save, then `GET` the assessment: topics, table and weights come back exactly as sent.
- [ ] A draft with a shortage saves and reports the shortage.
- [ ] An invalid level signal is refused with its message; a short table is not.
- [ ] Saving is refused with `ASSESSMENT_LIVE_LOCKED` once the assessment is live.

---

### BE-10 · From a shortage to AI generation and back

| | |
|---|---|
| **Type** | New · **Size** M · **Depends on** BE-07, BE-09, BE-19, BE-20 |

**Design**

- **p3:** **Generate missing questions** under the shortage list.
- **p18:** the Generate with AI dialog opens with a banner "Filling the gap for 'JS Functions & Async — Adaptive Check'. Your assessment draft is saved. We've added the topics and counts it's short of. You can raise any number, but not go below what the assessment needs." Counts show a locked minimum: "min 4".
- **p15, p20:** when it finishes, **Go back to Assessment Generation**, and "The shortage for JS Functions & Async — Adaptive Check is covered. Pick up where you left off."
- **p4:** back on step 2, "28 new questions are now available."

**Today:** no connection. Generation does not know about any assessment.

**Build**

- The check response (BE-07) gains `generationPrefill`: the shortage as one row per topic with easy, medium and hard counts. This is what the dialog shows and its minimums.
- `POST /questions/generate` accepts `sourceAssessmentId`. When present, the server refuses counts below the assessment's current shortage (`BELOW_ASSESSMENT_MINIMUM`) and stores the link on the request (BE-19).
- A request started from an assessment reports `shortageCovered`: the assessment's check is run again when the request finishes.
- The assessment response reports `questionsAddedSinceSave`, for the "28 new questions are now available" line.

**Done when**

- [ ] For the p3 example the prefill is Async/Await & Promises 0 / 4 / 4 and Error Handling 7 / 7 / 6, 28 in all.
- [ ] A request for fewer than the shortage with `sourceAssessmentId` is refused; more is accepted.
- [ ] After a full generation `shortageCovered` is true and the assessment's check says `canBuild`.
- [ ] After a partial generation `shortageCovered` is false and the remaining shortage is listed.
- [ ] The draft is untouched by generation: same topics, table and weights.

---

### BE-11 · Build the pool ("Generate Assessment")

| | |
|---|---|
| **Type** | Change · **Size** L · **Depends on** BE-09 |

**Design (p3, p5):** **Generate Assessment** is enabled only with no shortage. Then "Building your question pool. This usually takes under a minute. Keep this page open." with three lines: "Picked 8 common questions for every set", "Assigning 12 unique questions to each set (A+, A, B, C, D, E)", "Checking difficulty mix per set". Then **Review sets**.

**Today:** `POST /ai-assessment/map-questions` (`ai-assessment.mapping.service.ts`). It embeds the assessment text, searches the vector index by topic with no org filter, makes one set for a bootcamp's first assessment and six otherwise, creates sets E first, and gives each level its own difficulty quotas.

**Build**

A new builder that uses the saved table and the org's bank. The old mapping stays for the old routes.

1. Refuse unless the check says `canBuild`. Return `409 POOL_SHORT` with the shortage list, or `DISTRIBUTION_TOTAL_MISMATCH`.
2. In one transaction, remove this assessment's earlier sets and create six, in the order A+, A, B, C, D, E. A Baseline gets one set instead, labelled `BASELINE`, with no level.
3. For each topic and difficulty, take the org's questions. Put questions no other assessment in this module uses first.
4. Take the cell's common questions; give them to all six sets.
5. For each set take the cell's unique questions from what is left, preferring questions whose level tag matches the set. A question goes to one set only.
6. Positions: common first, then unique.
7. Check each set has exactly the table's mix. Set `pool_status = 'built'`.
8. Mappings in one module take turns, so two builds at once cannot take the same questions.

**API:** `POST /adaptive-assessment/assessments/:id/build-pool`

```json
{
  "assessmentId": 15,
  "steps": [
    { "key": "common_picked", "done": true, "count": 8 },
    { "key": "unique_assigned", "done": true, "perSet": 12 },
    { "key": "mix_checked", "done": true, "mixPerSet": { "easy": 6, "medium": 9, "hard": 5 } }
  ],
  "sets": [ { "id": 61, "levelCode": "A+" }, { "id": 62, "levelCode": "A" } ]
}
```

**Data:** `ai_assessment_question_sets`, `ai_assessment_questions`, `ai_assessment.pool_status`, `pool_built_at`.

**Done when**

- [ ] Six sets exist, ids rising from A+ to E. A Baseline has exactly one set, holding the table's questions and nothing common.
- [ ] Every set has the same 8 common questions and 12 of its own; no question is in two sets as unique; no set holds a question twice.
- [ ] Every set's topic and difficulty counts equal the table.
- [ ] Every question belongs to the caller's org.
- [ ] With a shortage, nothing is created and the response lists it.
- [ ] Building twice leaves six sets, not twelve.
- [ ] Building is refused once the assessment is live.

---

### BE-12 · Review the sets

| | |
|---|---|
| **Type** | Change · **Size** S · **Depends on** BE-11 |

**Design (p6, p9 "View sets"):** tiles Sets 6, Questions per set 20, Common / Unique 8 / 12, Mix per set "6 Easy · 9 Medium · 5 Hard". Tabs Set A+ to Set E. Per set: "Set # 61", "For students performing strongest in this module", "IDs are visible to admins only". "Common questions · 8 — same in all 6 sets", "Unique to Set A+ · 12". Each question: number, text, topic, difficulty, "Answer: …". **Show 4 more**.

**Today:** `GET /ai-assessment/:id/question-sets` returns sets with questions, `options` and `correctOption` (`ai-assessment.mapping.service.ts`, `getInstructorQuestionSetsPreview`). No summary, no answer text, sets in E to A+ order.

**API:** `GET /adaptive-assessment/assessments/:id/sets`

```json
{
  "summary": { "sets": 6, "questionsPerSet": 20, "common": 8, "unique": 12,
               "mixPerSet": { "easy": 6, "medium": 9, "hard": 5 } },
  "sets": [
    { "id": 61, "levelCode": "A+",
      "common": [ { "position": 1, "questionId": 4202, "question": "…",
                    "topicName": "Functions & Closures", "difficulty": "easy",
                    "options": { "1": "…" }, "correctOption": 2,
                    "answer": "The outer function's variables" } ],
      "unique": [ ] }
  ]
}
```

**Done when**

- [ ] Sets come back A+ first.
- [ ] `answer` is the text of the correct option.
- [ ] The `common` list is identical in all six sets. A Baseline returns one set with an empty `common` list.
- [ ] `POOL_NOT_BUILT` when the pool is not built or is stale.

---

### BE-13 · Settings: pass mark, time limit, proctoring

| | |
|---|---|
| **Type** | New · **Size** S · **Depends on** BE-05 |

**Design (p7)**

- **Passing % / Cutoff:** "Students who score at or above this pass the assessment." Example 60.
- **Time limit:** Hour and Minute. "Students see a countdown during the attempt. When it reaches zero, the attempt is submitted." Example 45 minutes.
- **Manage Proctoring Settings:** **Copy Paste** and **Tab Change** toggles. **Auto-submit after [3] violations**: "Every violation is logged in the submission report, and the attempt is submitted once this limit is reached."

**Today:** none of these exist. No column, no route.

**API:** `PATCH /adaptive-assessment/assessments/:id/settings`

```json
{
  "passingPercentage": 60,
  "timeLimitMinutes": 45,
  "proctoring": { "copyPaste": true, "tabChange": true, "maxViolations": 3 }
}
```

**Data:** `ai_assessment.passing_percentage`, `time_limit_minutes`, `proctor_copy_paste`, `proctor_tab_change`, `max_violations`.

**Done when**

- [ ] Passing % is a whole number from 0 to 100.
- [ ] Time limit is from 1 minute to 23 hours 59 minutes.
- [ ] `maxViolations` is required and at least 1 when either toggle is on, and ignored when both are off.
- [ ] Settings are refused with `ASSESSMENT_LIVE_LOCKED` once the assessment is live.

---

### BE-14 · Publish: now, schedule, or save as draft

| | |
|---|---|
| **Type** | Change · **Size** M · **Depends on** BE-11, BE-13 |

**Design (p8):** tabs **Publish Now**, **Schedule for Future**, **Save as Draft**. "All times in IST". Schedule needs Start and End, both required. "Dates before the start date are unavailable." "Add an end date and time to schedule." **Schedule Assessment**. "The schedule is checked again when you click. If the end time has passed by then, publishing is blocked."

**Today:** `POST /ai-assessment/:id/publish`, `/schedule`, `/draft` (`ai-assessment.crud.service.ts`). They require mapped sets and store the times as sent. Nothing checks that the end is after the start or in the future. Publishing assigns a set to every student.

**Build**

- One route with a mode. Before `now` or `schedule` it checks, in this order: the pool is built and not stale; settings are complete; the times are valid.
- Record `saved_by` and `saved_at` on every call. These decide which assessment is current (BE-16).
- No sets are assigned here. Sets are chosen when a student starts (BE-27).

| Mode | Result |
|---|---|
| `now` | `status = 'published'`, start is now, end is optional |
| `schedule` | `status = 'scheduled'`, start and end required |
| `draft` | `status = 'draft'`, times cleared |

**API:** `POST /adaptive-assessment/assessments/:id/publish` with `{ mode, startDatetime?, endDatetime? }`

**Done when**

- [ ] A schedule with no end is refused: `SCHEDULE_END_REQUIRED`.
- [ ] An end before the start: `SCHEDULE_END_BEFORE_START`. An end in the past: `SCHEDULE_END_IN_PAST`. A start in the past for a schedule: `SCHEDULE_START_IN_PAST`.
- [ ] Publishing with no pool: `POOL_NOT_BUILT`. With no settings: `SETTINGS_INCOMPLETE`, naming what is missing.
- [ ] The check uses the server's clock at the moment of the call.
- [ ] `saved_by` and `saved_at` are set.

---

### Group C: Managing assessments

### BE-15 · The assessment page, change schedule, and the live lock

| | |
|---|---|
| **Type** | New · **Size** M · **Depends on** BE-14 |

**Design (p9):** badges Scheduled, Baseline, Assessment #15. A line Draft — Scheduled — Published. "Goes live on 10 Oct, 10:00 AM IST. You can change the schedule until then. Editing is locked once it goes live." Cards: **Schedule** (Starts, Ends, Time limit) and **Assessment** (Sets "6 · Set #61 to #66 (A+ to E)", Questions per set "20 · 8 common + 12 unique", Passing %, Topics, Proctoring, Auto-submit "After 3 violations"). Buttons **View sets**, **Change schedule**.

**Today:** `GET /ai-assessment` returns raw rows. There is no lock: an assessment that students are taking can be re-mapped, which clears its sets.

**Build**

- `GET /adaptive-assessment/assessments/:id` returns everything on the page, plus `displayStatus`: `draft`, `scheduled`, `published` or `ended`, worked out from the status and the clock.
- `PATCH …/schedule` changes start and end while `displayStatus` is `scheduled`, with the checks of BE-14.
- **The lock:** once `displayStatus` is `published` or `ended`, details, blueprint, build, settings and schedule are all refused with `ASSESSMENT_LIVE_LOCKED`, and so is replacing a question in its sets (decision 32).

**Done when**

- [ ] A scheduled assessment whose start has passed reports `published`; one whose end has passed reports `ended`.
- [ ] The schedule can be changed before the start and not after.
- [ ] Every editing route refuses a live assessment.
- [ ] The response has `pool.sets` in A+ to E order and the topic names.

---

### BE-16 · List of assessments in a module, and which one is current

| | |
|---|---|
| **Type** | New · **Size** M · **Depends on** BE-14 |

**Design (p10):** "Students only see the most recent one. Older ones keep their results for reporting." A banner: "Riya Sharma saved another version 2 minutes after yours. Both are saved. Riya's is newer, so it's now the one students see. Yours is kept and hidden from students." Columns: Assessment (name, #, "(v2)", Baseline, one status line) | Status ("Opens …" / "Ended …") | Students ("42 attempted") | Saved (who, when) | Actions.

**Today:** `GET /ai-assessment?moduleId=` returns raw rows. One assessment per chapter, so "current" has no meaning.

**Build**

- **Current:** among the module's assessments that are not deleted and are scheduled or published, the one with the latest `saved_at`. Drafts are never current and never hide another.
- Per row: `visibility` is `current`, `hidden_newer_saved`, `ended` or `draft`.
- `version`: 2 for the second assessment in the module with the same name, and so on, so the frontend can show "(v2)".
- `attempted`: the number of students who submitted.
- `savedBy`: id and name; `savedByMe`.
- `supersededBy`: when a newer save hid this one, who and when, for the banner.

**API:** `GET /adaptive-assessment/modules/:moduleId/assessments`

```json
{
  "assessments": [
    { "id": 16, "title": "JS Functions & Async — Adaptive Check", "version": 2,
      "isBaseline": false, "status": "scheduled", "displayStatus": "scheduled",
      "visibility": "current", "startDatetime": "2026-10-10T10:00:00+05:30",
      "endDatetime": "2026-10-14T18:00:00+05:30", "attempted": 0,
      "savedBy": { "id": 77, "name": "Riya Sharma" }, "savedByMe": false,
      "savedAt": "2026-10-01T13:12:00+05:30", "canDelete": false }
  ]
}
```

**Done when**

- [ ] With two scheduled assessments, the later-saved one is `current` and the other is `hidden_newer_saved` with `supersededBy`.
- [ ] A draft saved last does not change which one is current.
- [ ] Deleted assessments are not listed.
- [ ] `attempted` counts submitted attempts only.

---

### BE-17 · Delete an assessment (soft delete)

| | |
|---|---|
| **Type** | New · **Size** M · **Depends on** BE-16 |

**Design (p11, p12):** "Delete this adaptive assessment? 'JS Fundamentals Checkpoint' will be removed for admins and students. It can't be undone." "42 students attempted it. Their module grades are kept. Their attempts will show as 'Assessment deleted' in reports." Checkbox "I understand this assessment will be deleted". "This is the Baseline for this module. The Baseline tag goes with it." Toast: "'JS Fundamentals Checkpoint' was deleted. 42 module grades were kept."

**Today:** there is no route to delete an assessment.

**Build**

- Mark the row with `deleted_at` and `deleted_by`. Nothing else is removed: sets, attempts, answers and violations stay.
- A deleted assessment is left out of every list, cannot be opened, started or submitted, and never counts as current.
- Its attempts still count in module grades, named "Assessment deleted" for staff (BE-33) and "an earlier assessment" for students (BE-34).
- Refuse while it is live ([decision D10](#appendix-d-open-decisions)).

**API:** `DELETE /adaptive-assessment/assessments/:id` with `{ "confirm": true }` returns `{ "deleted": true, "title": "…", "attempted": 42, "wasBaseline": true }`

**Done when**

- [ ] Without `confirm: true` the call is refused.
- [ ] After deleting, the list no longer shows it and students no longer see it.
- [ ] Its `student_assessment` and `student_answers` rows are all still there.
- [ ] Deleting the current assessment makes the next most recently saved one current.
- [ ] Deleting a live assessment is refused with `ASSESSMENT_LIVE_LOCKED`.

---

### BE-18 · Org context and the super admin error screen

| | |
|---|---|
| **Type** | Change · **Size** S · **Depends on** BE-02 |

**Design (p14):** for a super admin: "We couldn't load this organization's assessment data. This is usually temporary. Try again, or open the course from its organization." **Try again**, **Go to All Organizations**.

**Today:** a missing org is `400` with the text "orgId is required. Super admin must pass orgId as a query param." (`src/auth/resolve-org-id.ts`). The frontend cannot tell it from any other bad request.

**Build**

- `ORG_CONTEXT_REQUIRED` when a super admin sends no `orgId`.
- `ORG_MISMATCH` when the module's bootcamp is not in that org.
- `ORG_NOT_FOUND` when the org does not exist.
- Only a super admin may pass `?orgId=`. For everyone else the token's org is used.

**Done when**

- [ ] Each of the three cases returns its own code.
- [ ] A non-super-admin sending `?orgId=` for another org does not get that org's data.

---

### Group D: AI generation and the question bank

### BE-19 · Track every generation request

| | |
|---|---|
| **Type** | New · **Size** L · **Depends on** BE-01 |

**Design (p15, p16):** four states.

| State | Shown as |
|---|---|
| Generating | "Generating questions with AI. You can keep working. This stays here until it finishes." Cannot be closed. |
| Completed | "Questions generated. All requested questions were added to the Question Bank." |
| Completed with gaps | "Generated with gaps. Some questions couldn't be generated. Nothing is hidden — see exactly what's missing." |
| Failed | "Generation failed. No questions were added. Your assessment draft is still saved." |

"Fewer questions than requested is never shown as a plain success."

**Today:** `POST /questions/generate` returns job ids and forgets the request (`questions.service.ts`, `enqueueGeneration`). The worker tops up when a batch comes back short, and logs the final shortfall. A websocket event `questions:ready` carries a count when questions are indexed. Nothing stores what was asked for, and nothing can say "23 of 28".

**Build**

- A `question_generation_requests` row per request: org, who asked, what was asked per topic and difficulty, the options used, the assessment it came from, the number of jobs.
- Every job carries the request id. Every question it stores gets `generation_request_id`.
- As each job ends, successfully or not, the request's `finished_jobs` goes up. When all are finished the state is decided **from the bank**: count the questions with this request id per topic and difficulty.

| Outcome | State |
|---|---|
| Every count met | `completed` |
| Some stored, some counts not met | `completed_with_gaps` |
| None stored | `failed` |

- A request with no progress for 30 minutes is closed by the same rule, so a lost job cannot leave the badge spinning forever.

**Data:** new `question_generation_requests`; `zuvy_questions.generation_request_id`.

**Done when**

- [ ] 28 asked and 28 stored is `completed`.
- [ ] 28 asked and 23 stored is `completed_with_gaps`, never `completed`.
- [ ] 28 asked and none stored is `failed`.
- [ ] The counts in the request equal the questions in the bank with its id.
- [ ] A job that throws still counts as finished.
- [ ] Requests made the old way, with no new fields, still work.

---

### BE-20 · "Generate with AI": the request

| | |
|---|---|
| **Type** | Change · **Size** M · **Depends on** BE-19 |

**Design (p18, p19)**

- **Normal:** Topic (one or more), Subtopic (optional), Easy / Medium / Hard counts ("= 10 questions"), Cognitive Level (Remember, Understand, Apply, Analyze — one), Context / Course Content (optional), Learning Objective (optional). **Generate 10 Questions**.
- **Gap mode:** several topics, a count per topic and difficulty with a locked minimum, **Generate 28 Questions**.

**Today:** `POST /questions/generate` (`src/questions/dto/generate-questions.dto.ts`) already takes `topicConfigurations[]` with `questionCounts { easy, medium, hard }`, `subtopics`, `bloomsLevel`, `learningObjectives`, `focusAreas`. It has no field for course content and no link to an assessment. It returns job ids.

**Build**

- Add `context` (course content, passed to the prompt), `sourceAssessmentId`, `retryOfRequestId`.
- Accept `bloomsLevel` only as one of the six Bloom levels, in any case: `remember`, `understand`, `apply`, `analyze`, `evaluate`, `create`. The dialog offers the first four.
- Refuse a request with a total of 0, and cap the total per request at 500 questions. Course content is capped at 8,000 characters.
- Return the request id.

**API:** `POST /questions/generate`

```json
{
  "topicConfigurations": [
    { "topicName": "Async/Await & Promises", "topicDescription": "…",
      "totalQuestions": 8, "questionCounts": { "easy": 0, "medium": 4, "hard": 4 } },
    { "topicName": "Error Handling", "topicDescription": "…",
      "totalQuestions": 20, "questionCounts": { "easy": 7, "medium": 7, "hard": 6 } }
  ],
  "numberOfQuestions": 28,
  "bloomsLevel": "apply",
  "learningObjectives": "Learners can handle errors in async code…",
  "context": "",
  "sourceAssessmentId": 15
}
```

Response: `{ "generationRequestId": 204, "status": "generating", "totalRequested": 28 }`

**Done when**

- [ ] A two-topic request creates one request row with both topics' counts.
- [ ] `context` reaches the prompt.
- [ ] An unknown cognitive level is refused.
- [ ] The old response fields (`message`, `totalJobs`, `jobIds`) are still returned.

---

### BE-21 · The generation badge: current request, dismiss, retry

| | |
|---|---|
| **Type** | New · **Size** M · **Depends on** BE-19 |

**Design (p15, p17, p20):** the badge is "fixed … on every admin page while a generation job exists. Never shown to students. No counts on the badge." Generating cannot be closed. The other three can. Completed shows **Go back to Assessment Generation** "when started from an assessment". Failed shows **Retry**. The Question Bank shows "Live" while generating.

**Today:** only the websocket event `questions:ready` (`question-index.processor.ts`).

**Build**

- "My current request": the caller's latest request that is generating, or finished and not dismissed.
- Dismiss a finished request. A generating one cannot be dismissed.
- Retry a failed request: a new request with the same counts and options, linked by `retry_of_id`.
- A websocket event `generation:updated` to the requester whenever a request changes state, so the badge does not have to poll. Polling the route also works.

**API**

- `GET /questions/generation-requests/current`
- `POST /questions/generation-requests/:id/dismiss`
- `POST /questions/generation-requests/:id/retry`

```json
{
  "id": 204, "status": "completed",
  "startedFromAssessment": { "id": 15, "title": "JS Functions & Async — Adaptive Check" },
  "shortageCovered": true,
  "canDismiss": true, "canRetry": false,
  "createdAt": "…", "completedAt": "…"
}
```

`current` returns `{ "request": { … } }`, and `{ "request": null }` when there is nothing to show.

**Done when**

- [ ] While generating, `canDismiss` is false and dismiss is refused.
- [ ] After dismiss, `current` returns `{ "request": null }`.
- [ ] Retry is refused unless the request failed.
- [ ] One user never sees another user's request.
- [ ] A student token gets `403`.

---

### BE-22 · Gaps: "See what's missing" and "Generate the remaining N"

| | |
|---|---|
| **Type** | New · **Size** M · **Depends on** BE-19, BE-21 |

**Design (p20, p21):** "Generated 23 of the 28 questions you asked for. These weren't generated, so 'JS Functions & Async — Adaptive Check' is still short:" then "Error Handling · Hard — asked for 6, got 2 (4 missing)". Buttons **Generate the remaining 5** and **Go back to Assessment Generation**. When complete: "The shortage for … is covered. Pick up where you left off."

**Today:** nothing.

**API**

- `GET /questions/generation-requests/:id`

```json
{
  "id": 204, "status": "completed_with_gaps",
  "totalRequested": 28, "totalGenerated": 23,
  "gaps": [
    { "topicName": "Error Handling", "difficulty": "hard",
      "requested": 6, "generated": 2, "missing": 4 },
    { "topicName": "Async/Await & Promises", "difficulty": "hard",
      "requested": 4, "generated": 3, "missing": 1 }
  ],
  "startedFromAssessment": { "id": 15, "title": "…" },
  "shortageCovered": false,
  "remainingShortage": [ ]
}
```

- `POST /questions/generation-requests/:id/generate-remaining` starts a new request for exactly the gaps, with the same options and the same assessment link.

**Done when**

- [ ] `gaps` lists only cells where fewer were generated than asked.
- [ ] `totalRequested − totalGenerated` equals the sum of `missing`.
- [ ] "Generate remaining" asks for the gap and nothing else.
- [ ] It is refused when there is no gap.

---

### BE-23 · Question Bank list: usage and "New"

| | |
|---|---|
| **Type** | Change · **Size** S · **Depends on** BE-19 |

**Design (p17, p20, p21):** columns Domain Name, Question Name, Topic, Difficulty, **Usage** (0, 1, 2), Actions. Filters All Topics and All Difficulties. Items Per Page 20. New questions "are at the top of the Zuvy Eval list, marked New".

**Today:** `GET /questions` filters by topic and difficulty, pages, and sorts newest first (`questions.crud.service.ts`, `findAll`). No usage count. No way to tell which are new.

**Build**

- `usage`: the number of assessments, not deleted, whose sets hold the question.
- `isNew`: the question came from the caller's latest generation request that is not dismissed.
- `canDelete`: false when `usage` is above 0.

**Done when**

- [ ] A question in three sets of one assessment has `usage` 1.
- [ ] A question only in a deleted assessment has `usage` 0.
- [ ] After a generation, the new questions are first and `isNew`; after dismiss they are not.
- [ ] Filtering and paging work as before.

---

### BE-24 · Delete questions safely, one or many

| | |
|---|---|
| **Type** | Change · **Size** M · **Depends on** BE-23 |

**Design (p17):** the bin is greyed out when Usage is above 0. **Delete MCQs (3)** deletes the selection. Toast: "2 MCQs deleted. 1 wasn't deleted because it's used in an assessment: 'Which method waits for every Promise in an array to resolve?' — used in JS Functions & Async — Adaptive Check".

**Today:** `DELETE /questions/:id` deletes the row (`questions.crud.service.ts`, `remove`). The database then removes it from every set, including live ones, and deletes every student's answer to it. Its search vector stays behind.

**Build**

- `DELETE /questions/:id` refuses with `409 QUESTION_IN_USE` and the assessments using it.
- `POST /questions/bulk-delete` deletes what it can and reports the rest.
- A question that students have answered is treated as in use, whatever the state of its assessment, so no recorded answer is ever removed.
- A deleted question's vector is removed too.

**API:** `POST /questions/bulk-delete` with `{ "ids": [11, 12, 13] }`

```json
{
  "deleted": [11, 13],
  "notDeleted": [
    { "id": 12, "question": "Which method waits for every Promise in an array to resolve?",
      "usedIn": [ { "id": 15, "title": "JS Functions & Async — Adaptive Check" } ] }
  ]
}
```

**Done when**

- [ ] A question in a set is not deleted, alone or in bulk.
- [ ] A bulk delete of three with one in use deletes two and names the third with its assessment.
- [ ] A question of another org is not deleted and not revealed.
- [ ] No row is ever removed from `student_answers` by deleting a question.

---

### BE-25 · Topics: one list, created from anywhere

| | |
|---|---|
| **Type** | Change · **Size** S · **Depends on** decision D6 |

**Design (p3, p18, p22):** "One topic list for Question Bank, Generate with AI and Adaptive Assessments. A topic added anywhere shows up everywhere." In the generation dialog: a **New topic name** box and **+ Add topic**; then "'Async Iterators' was created. It's now in Manage Topics and every topic picker." In Manage Topics a **New** tag and **+ Add New Topic**.

**Today:** `POST /topic` and `GET /topic` exist, per org (`topic.service.ts`). Zuvy's own Question Bank uses a different list, `zuvy_tags`, which is shared by all orgs.

**Build**

- `POST /topic` refuses a name that already exists in the org, ignoring case and spacing, and returns the existing topic's id.
- Topic responses include `createdAt`, so the frontend can show "New".
- Deleting a topic that has questions or is selected by an assessment is refused.

**Done when**

- [ ] A topic created from the generation dialog is in `GET /topic` and `GET /topic/with-difficulty-levels` at once, with 0 questions.
- [ ] "async iterators" is refused when "Async Iterators" exists.
- [ ] A topic never appears in another org's list.

---

### Group E: The student

### BE-26 · The student's state card

| | |
|---|---|
| **Type** | New · **Size** M · **Depends on** BE-14, BE-16 |

**Design (p23, p24, p26, p27):** five states.

| State | Shows |
|---|---|
| Scheduled | "Assessment Scheduled. Opens 10 Oct, 10:00 AM IST. Ends 14 Oct, 6:00 PM IST. The assessment will be available shortly". **Start Assessment** disabled. |
| Open | "Assessment Open. Ends … Closes in 3 days 8 hours". "This assessment is proctored. Switching tabs and copy-paste are tracked. After a maximum of 3 violations, your attempt is submitted automatically. Once you start, the 45-minute timer can't be paused." |
| In progress | (returns to the attempt) |
| Completed | "You submitted on 11 Oct, 10:31 AM IST." "13 / 20 · 65%". "Passed · pass mark 60%". |
| Ended | "It closed on 14 Oct, 6:00 PM IST and you didn't attempt it. Talk to your mentor if you think this is wrong." |

Tiles on the first two: Questions "20 MCQs", Time limit "45 minutes", To pass "60%".

**Today:** `GET /ai-assessment/by/studentId` lists the student's assessments with a status number. No state, no time limit, no pass mark.

**Build**

- For a module, find the current assessment (BE-16). If the student has an attempt on an older or deleted one and none on the current one, the current one is still what they see.
- Work out the state from the schedule, the clock and the student's attempt.
- The student must be enrolled in the bootcamp.

**API:** `GET /adaptive-assessment/student/modules/:moduleId/assessment`

```json
{
  "assessmentId": 15, "title": "JS Functions & Async — Adaptive Check",
  "state": "open",
  "opensAt": "2026-10-10T10:00:00+05:30", "endsAt": "2026-10-14T18:00:00+05:30",
  "questions": 20, "timeLimitMinutes": 45, "passingPercentage": 60,
  "proctoring": { "copyPaste": true, "tabChange": true, "maxViolations": 3 },
  "attempt": null, "result": null
}
```

Returns `{ "assessmentId": null }` when the module has no assessment for students.

**Done when**

- [ ] Each of the five states is returned for the right situation.
- [ ] A draft or deleted assessment is never returned.
- [ ] The response has no set id, no level and no Baseline flag.
- [ ] A student who is not enrolled gets `NOT_ENROLLED`.

---

### BE-27 · Start an attempt and choose the set

| | |
|---|---|
| **Type** | New · **Size** L · **Depends on** BE-03, BE-11, BE-26 |

**Design (p24, p25):** **Start Assessment**. "Questions are picked to match how you've been doing in this module." "Once you start, the 45-minute timer can't be paused." Then "Question 7 of 20", four options, a 1 to 20 navigator.

**Today:** every enrolled student is given a set when the assessment is published, from their last level in the bootcamp (`ai-assessment.crud.service.ts`, `assignQuestionSetsToStudents`). A student who joins later has no row and cannot take it. There is no start time.

**Build**

- On the first start: check enrolment and that the assessment is open; compute the student's level signal from the assessment's chosen chapters and weights (Appendix A.5); map it to a level through the `levels` table; pick that level's set, or Set C with no result. For a Baseline none of that happens: every student gets its one set.
- Store the attempt: the set, `started_at`, `deadline_at`, and the signal used.
- Return the set's questions in the student's own order, without correct answers.
- Starting again returns the same attempt, never a new one.

**API:** `POST /adaptive-assessment/student/assessments/:id/start`

```json
{
  "assessmentId": 15,
  "startedAt": "…", "deadlineAt": "…", "secondsLeft": 2700,
  "violationCount": 0, "maxViolations": 3,
  "questions": [
    { "questionId": 4202, "position": 1, "question": "…",
      "options": { "1": "…", "2": "…", "3": "…", "4": "…" },
      "selectedOption": null }
  ]
}
```

**Data:** `student_assessment.question_set_id` (existing), `started_at`, `deadline_at`, `level_signal_score`.

**Done when**

- [ ] A student with 85% in the chosen chapters gets the set for that band; one with no results gets Set C.
- [ ] Two students in the same set get the same questions in different orders.
- [ ] Starting twice returns the same set, start time and deadline.
- [ ] A student who enrolled after the assessment was published can start.
- [ ] Starting before the open time or after the end is refused.
- [ ] No correct answer is in the response.

---

### BE-28 · Save answers and resume

| | |
|---|---|
| **Type** | New · **Size** M · **Depends on** BE-27 |

**Design (p25):** **Save & Next**, **Previous**, and a navigator that shows which questions are answered.

**Today:** answers reach the server only at submit (`ai-assessment.service.ts`, `submitAndScore`). A closed tab loses everything.

**Build**

- Save one answer. It replaces any earlier answer to the same question. `null` clears it.
- Refused when the question is not in the student's set, when the attempt is submitted, or after the deadline.
- `start` (BE-27) returns saved answers and the seconds left, so a reload resumes.

**API:** `PUT /adaptive-assessment/student/assessments/:id/answers/:questionId` with `{ "selectedOption": 2 }` returns `{ "saved": true, "answered": 7, "secondsLeft": 1935 }`

**Data:** `student_answers` (existing; one row per student, assessment and question).

**Done when**

- [ ] Save, reload, start: the answer comes back.
- [ ] Saving twice leaves one row.
- [ ] A question from another set is refused.
- [ ] A save after the deadline is refused with `ATTEMPT_TIME_UP`.

---

### BE-29 · The timer and automatic submission

| | |
|---|---|
| **Type** | New · **Size** M · **Depends on** BE-28, BE-31 |

**Design (p7, p25):** "32:15 left". "When the timer hits 0:00, your answers are submitted automatically." "Students see a countdown during the attempt. When it reaches zero, the attempt is submitted."

**Today:** no time limit. A fix on a branch refuses submissions after the assessment's end time; nothing is per student.

**Build**

- The deadline is `started_at + time limit`, or the assessment's end if that is sooner. The server's clock decides.
- A submit that arrives within 30 seconds after the deadline is accepted as sent.
- A later one is scored from the answers saved before the deadline.
- An attempt nobody submitted is closed and scored from its saved answers the first time it is read after its deadline: by the student's state card, a start, a save, a submit, or a staff report. There is no background sweep.
- Such an attempt is marked `submission_type = 'timer'`.

**Done when**

- [ ] `secondsLeft` never exceeds the time to the assessment's end.
- [ ] An attempt left open past its deadline shows as completed with the score of its saved answers.
- [ ] A submit 10 seconds late counts; one 5 minutes late is scored from saved answers.
- [ ] Closing an attempt twice produces one result.

---

### BE-30 · Proctoring violations

| | |
|---|---|
| **Type** | New · **Size** M · **Depends on** BE-13, BE-27, BE-31 |

**Design (p7, p13, p25):** "Tab switch detected — 1 of 3. At 3 violations your attempt is submitted automatically." In the report: "Tab change", "Copy paste attempt"; "Warning shown (1 of 3)"; "Auto-submitted".

**Today:** nothing.

**Build**

- The frontend reports each violation with its type. The server stores it with its own clock and a running number.
- A type whose toggle is off is not counted.
- When the count reaches the limit, the server submits the attempt in the same call, marks it `submission_type = 'violations'`, and records the violation's action as `auto_submitted`.

**API:** `POST /adaptive-assessment/student/assessments/:id/violations` with `{ "type": "tab_change" }` returns `{ "count": 1, "limit": 3, "autoSubmitted": false }`

**Data:** new `ai_assessment_violations`; `student_assessment.violation_count`.

**Done when**

- [ ] The third violation of three returns `autoSubmitted: true` and the attempt is completed.
- [ ] With Tab Change off, a tab change is not counted.
- [ ] A violation after submit is ignored.
- [ ] Two violations arriving at once produce two rows numbered 1 and 2, not two 1s.

---

### BE-31 · Submit, score, pass or fail

| | |
|---|---|
| **Type** | Change · **Size** M · **Depends on** BE-28 |

**Design (p25, p26):** **Submit**. Then "13 / 20 · 65%" and "Passed · pass mark 60%".

**Today:** `POST /ai-assessment/submit-score` scores only the questions the client sends, so one correct answer sent alone scores 100%. It accepts a second submission and students who are not assigned. A fix is on the branch `fix/submit_score_integrity`. There is no pass mark.

**Build**

- Score against the student's whole set: a question with no answer is wrong; a question outside the set is ignored.
- The submit may carry final answers; they are merged over the saved ones.
- Store `score`, `total_questions`, `percentage`, `passed` (percentage at or above the pass mark), `submitted_at`, `submission_type = 'manual'`.
- A second submit returns the stored result.
- Keep writing the student's level for this assessment, as today.

**API:** `POST /adaptive-assessment/student/assessments/:id/submit` with `{ "answers": [{ "questionId": 4202, "selectedOption": 2 }] }` (optional)

```json
{ "score": 13, "totalQuestions": 20, "percentage": 65,
  "passed": true, "passingPercentage": 60, "submittedAt": "…" }
```

**Done when**

- [ ] Sending one correct answer for a 20-question set scores 1 of 20.
- [ ] 12 of 20 with a pass mark of 60 is passed; 11 of 20 is not.
- [ ] Two submits at once produce one result.
- [ ] The result is the same whether answers were saved one by one or sent at submit.

---

### BE-32 · Result and "View answers"

| | |
|---|---|
| **Type** | Change · **Size** S · **Depends on** BE-31 |

**Design (p26):** "You submitted on 11 Oct, 10:31 AM IST." **View answers**.

**Today:** `GET /ai-assessment/result` returns the score and each question's chosen and correct option. `POST /ai-assessment/questions/explain` returns an explanation, and on `dev` it can be called before submitting.

**Build**

- The result with the pass mark, pass or fail, and the submit time.
- Answers with the question text, options, chosen option, correct option and whether it was right, in the order the student saw them.
- Nothing before the student has submitted. Explanations too.

**API:** `GET /adaptive-assessment/student/assessments/:id/result`, and `GET /adaptive-assessment/student/assessments/:id/questions/:questionId/explanation` for one question's explanation (decision 31).

**Done when**

- [ ] Before submit: `ATTEMPT_NOT_SUBMITTED`, and explanations are refused.
- [ ] After submit, an explanation is given for a question of the student's set and refused with `QUESTION_NOT_IN_SET` for any other.
- [ ] After submit the order matches the attempt.
- [ ] A student cannot read another student's result.

---

### Group F: Reports

### BE-33 · Module grades for staff

| | |
|---|---|
| **Type** | New · **Size** L · **Depends on** BE-03, BE-17, decision D4 |

**Design (p12):** "Module grades — JavaScript Fundamentals. A student's grade is calculated per module. It stays even when an assessment it came from is deleted." Columns: Student (name, email) | Module grade "78%" | Current level "Set A" | Graded from "Closures Quiz · Promises Coding Challenge · JS Fundamentals Checkpoint [Assessment deleted]". With nothing graded: "—", "Set C · no results yet", "No graded chapters in this module".

**Today:** nothing. The eval server knows only a student's level from their last adaptive assessment.

**Build**

- For every student of the module's bootcamp: their percentage in each graded item they have a result in. Items are the module's Quiz, Coding Problem and Assessment chapters, and its adaptive assessments, deleted ones included.
- The grade is the plain average of those percentages ([decision D4](#appendix-d-open-decisions)).
- The level is the grade's band in the `levels` table. No result is Set C with `noResults: true`.

**API:** `GET /adaptive-assessment/modules/:moduleId/grades`

```json
{
  "moduleName": "JavaScript Fundamentals",
  "students": [
    { "studentId": 501, "name": "Priya Raman", "email": "priya.r@navgurukul.org",
      "grade": 78, "levelCode": "A", "noResults": false,
      "gradedFrom": [
        { "type": "quiz", "title": "Closures Quiz", "percentage": 80 },
        { "type": "coding_problem", "title": "Promises Coding Challenge", "percentage": 100 },
        { "type": "adaptive_assessment", "title": "JS Fundamentals Checkpoint",
          "percentage": 55, "deleted": true }
      ] }
  ]
}
```

**Done when**

- [ ] A student with results in two chapters has the average of the two.
- [ ] A deleted assessment's attempt still counts and has `deleted: true`.
- [ ] A student with no results has `grade: null`, level C, `noResults: true`.
- [ ] Deleting an assessment does not change any grade.

---

### BE-34 · The student's own module grade

| | |
|---|---|
| **Type** | New · **Size** S · **Depends on** BE-33 |

**Design (p28):** "Your grade in this module 78%. From Closures Quiz, Promises Coding Challenge and an earlier assessment." "An assessment you took in this module was removed by your instructor. Your grade hasn't changed."

**API:** `GET /adaptive-assessment/student/modules/:moduleId/grade`

```json
{ "grade": 78,
  "sources": [ "Closures Quiz", "Promises Coding Challenge", "an earlier assessment" ],
  "assessmentRemoved": true }
```

**Done when**

- [ ] The grade equals the one staff see for that student.
- [ ] A deleted assessment is named only "an earlier assessment".
- [ ] No level or set is in the response.

---

### BE-35 · Submissions list

| | |
|---|---|
| **Type** | New · **Size** S · **Depends on** BE-31 |

**Design (p10, p13):** the **Submissions** action on the list, and "Back to submissions" on the detail page. The list page itself is not drawn.

**Build:** per student of the bootcamp: name, email, the set (id and level), status (not started, in progress, submitted), score, percentage, pass or fail, start and submit times, how it was submitted, violation count.

**API:** `GET /adaptive-assessment/assessments/:id/submissions`

**Done when**

- [ ] Every enrolled student is listed, including those who have not started.
- [ ] Attempts whose deadline has passed are closed before the list is returned.

---

### BE-36 · One student's submission, with the proctoring log

| | |
|---|---|
| **Type** | New · **Size** S · **Depends on** BE-30, BE-35 |

**Design (p13):** "Priya Raman", "Auto-submitted after 3 violations", "Assessment #15", "Set #64 · C". Score "11 / 20 · 55%", Result "Below 60% pass mark", Started, Submitted "… (auto)". Proctoring log: # | Violation | Time | Result.

**API:** `GET /adaptive-assessment/assessments/:id/submissions/:studentId`

```json
{
  "student": { "id": 501, "name": "Priya Raman" },
  "assessment": { "id": 15, "title": "…" },
  "set": { "id": 64, "levelCode": "C" },
  "score": 11, "totalQuestions": 20, "percentage": 55,
  "passed": false, "passingPercentage": 60,
  "startedAt": "…", "submittedAt": "…", "submissionType": "violations",
  "violations": [
    { "sequence": 1, "type": "tab_change", "occurredAt": "…", "action": "warning", "limit": 3 },
    { "sequence": 2, "type": "copy_paste", "occurredAt": "…", "action": "warning", "limit": 3 },
    { "sequence": 3, "type": "tab_change", "occurredAt": "…", "action": "auto_submitted", "limit": 3 }
  ]
}
```

**Done when**

- [ ] Violations are in the order they happened.
- [ ] `submissionType` is `manual`, `timer` or `violations`.
- [ ] A student who has not started returns `404 ATTEMPT_NOT_FOUND`.

---

### Group G: Housekeeping

### BE-37 · Merge the three fixes already written

| | |
|---|---|
| **Type** | Merge · **Size** S · **Depends on** nothing |

Three branches are pushed and waiting. The redesign needs the first two.

| Branch | What it gives |
|---|---|
| `fix/staff-only-endpoints` | The staff role check; `/vector` and `/storage` behind login; explanations only after submit |
| `fix/submit_score_integrity` | Scoring against the whole set; one submission; end time enforced |
| `chore/question_set_freshness` | Each student's own question order; replacing a common question in every set |

**Done when**

- [ ] All three are merged into `dev`, or the redesign branch is built on top of them.

---

### BE-38 · Switch over and clean up

| | |
|---|---|
| **Type** | Change · **Size** M · **Depends on** every other ticket, and the new frontend being live |

**Build**

- Remove the old `/ai-assessment` routes the new frontend no longer calls, and the old mapping code.
- Decide what happens to assessments created the old way: leave them readable, or mark them ended. Until then the two flows are kept apart both ways (decisions 20 and 26 in section 0): each flow's routes see only its own assessments, and module grades count both.
- Update the architecture document.

**Done when**

- [ ] No frontend request goes to a removed route for a week before it is removed.
- [ ] Old assessments still open in the list and in reports.

---

## 6. Build order

| Step | Tickets | What works at the end |
|---|---|---|
| 1 | BE-37, BE-01, BE-02, BE-03 | The base: roles, tables, access to module data |
| 2 | BE-04, BE-05, BE-06, BE-07, BE-08, BE-09 | Wizard steps 1 and 2, with the shortage shown |
| 3 | BE-11, BE-12 | Sets are built and reviewed |
| 4 | BE-13, BE-14, BE-15, BE-16, BE-17, BE-18 | Settings, publishing, the list, delete: the whole instructor path |
| 5 | BE-19, BE-20, BE-21, BE-22, BE-10 | Tracked generation, the badge, and the shortage hand-off |
| 6 | BE-23, BE-24, BE-25 | The Question Bank page |
| 7 | BE-26, BE-27, BE-28, BE-31, BE-32 | A student can take an assessment |
| 8 | BE-29, BE-30 | The timer and proctoring |
| 9 | BE-33, BE-34, BE-35, BE-36 | Reports |
| 10 | BE-38 | The old flow is gone |

Steps 2 to 4 and step 5 do not depend on each other and can be built by two people at once. Steps 7 to 9 need steps 1 to 4.

**Rough total:** 4 large, 21 medium and 13 small tickets.

---

## Appendix A. Rules and formulas

### A.1 Common and unique

For `N` questions per set: `common = round(0.4 × N)`, `unique = N − common`. The pool holds `common + 6 × unique` different questions. For 20: 8, 12 and **80**.

A Baseline has one set: `common = 0`, `unique = N`, and the pool holds `N` questions. For 20: 0, 20 and **20**.

### A.2 What the pool needs

The table gives a count `n` for each topic and difficulty (a "cell"). The counts add up to `N`.

1. Each cell's ideal share of the common questions is `n × common ÷ N`.
2. Give each cell the whole part of its share. Hand the common questions left over, one each, to the cells with the largest fractional part. A tie goes to the larger `n`, then the earlier topic, then easy before medium before hard.
3. `cellUnique = n − cellCommon`.
4. **`needs = cellCommon + 6 × cellUnique`**. For a Baseline, `needs = n`.
5. `has` is the org's count for that topic and difficulty. `short = max(0, needs − has)`.
6. A topic is "Enough" when none of its cells is short; otherwise "`sum` short".

The example on p3:

| Topic | n (E / M / H) | common | unique | needs | has | short |
|---|---|---|---|---|---|---|
| Functions & Closures | 2 / 4 / 2 | 1 / 1 / 1 | 1 / 3 / 1 | 7 / 19 / 7 | 14 / 22 / 11 | 0 |
| Async/Await & Promises | 2 / 3 / 2 | 1 / 1 / 1 | 1 / 2 / 1 | 7 / 13 / 7 | 10 / 9 / 3 | 0 + 4 + 4 = 8 |
| Error Handling | 2 / 2 / 1 | 1 / 1 / 0 | 1 / 1 / 1 | 7 / 7 / 6 | 0 / 0 / 0 | 7 + 7 + 6 = 20 |
| **Total** | **20** | **8** | **12** | **80** | | **28** |

### A.3 The proposed table

The design says "Proposed from availability" and gives no formula. This one reproduces its example exactly.

1. **Per topic:** weight = `0.75 × (1 ÷ topics) + 0.25 × (topic's questions ÷ all selected topics' questions)`. With an empty bank the split is even. Multiply by `N` and round by largest remainder.
2. **Per difficulty:** 30% easy, 45% medium, 25% hard, rounded the same way.

For 47, 22 and 0 questions and `N = 20`: 8, 7 and 5, split 2-4-2, 2-3-2 and 2-2-1.

### A.4 Building the sets

See BE-11. Sets are created A+ to E so their ids rise in that order. Common questions take positions 1 to `common`.

### A.5 The level signal

- The assessment stores `[{ chapterId, weightage }]`. Whole numbers from 1 to 100, adding up to 100.
- A student's signal is the weighted average of their percentage in those chapters. A chapter with no result is left out and the other weights are scaled up.
- The signal maps to a level through the `levels` table. No result in any chosen chapter is **Set C**.

Example: weights 50 / 30 / 20, results 80, none, 60. Signal = (80 × 50 + 60 × 20) ÷ 70 = **74.29**.

### A.6 Time

`deadline = started_at + time limit`, or the assessment's end if sooner. See BE-29.

### A.7 Which assessment students see

Among a module's assessments that are not deleted and are scheduled or published: the one with the latest `saved_at`.

### A.8 Baseline

The first adaptive assessment in a module that is not deleted, decided when it is created. Stored on the assessment. Staff only.

A Baseline has **one set**, labelled `BASELINE`, with no level. Every student who takes it gets that set, in their own question order. It has no common questions and no level signal, and its result is recorded like any other. Assessments created after it have six sets.

### A.9 Display status

| Stored status | Clock | Display |
|---|---|---|
| `draft` | any | `draft` |
| `scheduled` | before start | `scheduled` |
| `scheduled` or `published` | from start to end | `published` |
| `scheduled` or `published` | after end | `ended` |

### A.10 Zuvy tables the eval server reads

Read-only. Names from Zuvy's `drizzle/schema.ts`.

| Need | Table and rule |
|---|---|
| Chapter type | `zuvy_module_chapter.topic_id`: 3 Coding Problem, 4 Quiz, 6 Assessment |
| A quiz chapter counts | `topic_id = 4` and `quiz_questions` lists at least one question |
| A coding chapter counts | `topic_id = 3` and `coding_questions` is set |
| An assessment chapter counts | `zuvy_outsourse_assessments` (joined on `chapter_id`) has `total_mcq_questions > 0` or `total_coding_questions > 0`, or rows in `zuvy_outsourse_quizzes` or `zuvy_outsourse_coding_questions` |
| "Latest" chapter | Highest `order`, then highest `id`. Chapters have no created date. |
| Quiz result | `zuvy_quiz_tracking` for the chapter and student, `assessment_submission_id IS NULL`, a chosen option, latest row per question. Correct answers ÷ questions in the chapter. Correctness is recomputed from `zuvy_module_quiz_variants.correct_option`. |
| Coding result | `zuvy_practice_code` for the chapter and student, `action = 'submit'`, `submission_id IS NULL`. 100 if any is `'Accepted'`, else 0. No row is no result. |
| Assessment result | `zuvy_assessment_submission.percentage`, joined through `zuvy_outsourse_assessments`; `active = true`, `submited_at IS NOT NULL`, the latest |
| Students | `zuvy_batch_enrollments` for the bootcamp with `batch_id IS NOT NULL`, joined to `users` |
| Org of a module | `zuvy_course_modules.bootcamp_id` → `zuvy_bootcamps.organization_id` |

---

## Appendix B. Data model

### B.1 `ai_assessment`: new columns

| Column | Type | For |
|---|---|---|
| `is_baseline` | boolean, default false | BE-05 |
| `question_distribution` | jsonb | BE-09. `[{ topicId, topicName, easy, medium, hard }]` |
| `level_signal` | jsonb | BE-09. `[{ chapterId, weightage }]` |
| `wizard_step` | integer | BE-09 |
| `pool_status` | varchar(16), default `'not_built'` | BE-11. `not_built`, `built`, `stale` |
| `pool_built_at` | timestamptz | BE-11 |
| `passing_percentage` | integer | BE-13 |
| `time_limit_minutes` | integer | BE-13 |
| `proctor_copy_paste` | boolean, default false | BE-13 |
| `proctor_tab_change` | boolean, default false | BE-13 |
| `max_violations` | integer | BE-13 |
| `created_by` | integer | BE-05 |
| `saved_by`, `saved_at` | integer, timestamptz | BE-14, BE-16 |
| `deleted_at`, `deleted_by` | timestamptz, integer | BE-17 |

### B.2 `student_assessment`: new columns

| Column | Type | For |
|---|---|---|
| `started_at`, `deadline_at`, `submitted_at` | timestamptz | BE-27, BE-29, BE-31 |
| `submission_type` | varchar(16) | `manual`, `timer`, `violations` |
| `score`, `total_questions` | integer | BE-31 |
| `percentage` | numeric(5,2) | BE-31 |
| `passed` | boolean | BE-31 |
| `violation_count` | integer, default 0 | BE-30 |
| `level_signal_score` | numeric(5,2) | BE-27 |

`status` keeps its meaning: 0 not submitted, 1 submitted. "In progress" is `started_at` set and `status` 0.

### B.3 `zuvy_questions`: new column

| Column | Type | For |
|---|---|---|
| `generation_request_id` | integer | BE-19, BE-23 |

### B.4 New table `question_generation_requests`

| Column | Type |
|---|---|
| `id` | serial, primary key |
| `org_id`, `requested_by` | integer |
| `status` | varchar(24): `generating`, `completed`, `completed_with_gaps`, `failed` |
| `source_assessment_id`, `retry_of_id` | integer, nullable |
| `requested` | jsonb: `[{ topicName, easy, medium, hard }]` |
| `params` | jsonb: cognitive level, subtopics, context, learning objective |
| `total_requested`, `total_generated` | integer |
| `total_jobs`, `finished_jobs` | integer |
| `error` | text |
| `dismissed_at`, `completed_at`, `created_at`, `updated_at` | timestamptz |

### B.5 New table `ai_assessment_violations`

| Column | Type |
|---|---|
| `id` | serial, primary key |
| `student_assessment_id` | integer |
| `type` | varchar(24): `tab_change`, `copy_paste` |
| `sequence` | integer |
| `action` | varchar(24): `warning`, `auto_submitted` |
| `occurred_at` | timestamptz |

---

## Appendix C. Routes and error codes

### C.1 Staff

| Method and path | Ticket |
|---|---|
| `GET /adaptive-assessment/modules/:moduleId/eligibility` | BE-04 |
| `GET /adaptive-assessment/modules/:moduleId/assessments` | BE-16 |
| `GET /adaptive-assessment/modules/:moduleId/graded-chapters` | BE-08 |
| `GET /adaptive-assessment/modules/:moduleId/grades` | BE-33 |
| `POST /adaptive-assessment/assessments` | BE-05 |
| `GET /adaptive-assessment/assessments/:id` | BE-05, BE-15 |
| `PATCH /adaptive-assessment/assessments/:id/details` | BE-05 |
| `POST /adaptive-assessment/assessments/:id/distribution/propose` | BE-07 |
| `POST /adaptive-assessment/assessments/:id/distribution/check` | BE-07 |
| `PUT /adaptive-assessment/assessments/:id/blueprint` | BE-09 |
| `POST /adaptive-assessment/assessments/:id/build-pool` | BE-11 |
| `GET /adaptive-assessment/assessments/:id/sets` | BE-12 |
| `PATCH /adaptive-assessment/assessments/:id/settings` | BE-13 |
| `POST /adaptive-assessment/assessments/:id/publish` | BE-14 |
| `PATCH /adaptive-assessment/assessments/:id/schedule` | BE-15 |
| `DELETE /adaptive-assessment/assessments/:id` | BE-17 |
| `GET /adaptive-assessment/assessments/:id/submissions` | BE-35 |
| `GET /adaptive-assessment/assessments/:id/submissions/:studentId` | BE-36 |

### C.2 Question bank and generation

| Method and path | Ticket |
|---|---|
| `POST /questions/generate` (changed) | BE-20 |
| `GET /questions/generation-requests/current` | BE-21 |
| `GET /questions/generation-requests/:id` | BE-22 |
| `POST /questions/generation-requests/:id/dismiss` | BE-21 |
| `POST /questions/generation-requests/:id/retry` | BE-21 |
| `POST /questions/generation-requests/:id/generate-remaining` | BE-22 |
| `GET /questions` (changed) | BE-23 |
| `DELETE /questions/:id` (changed) | BE-24 |
| `POST /questions/bulk-delete` | BE-24 |
| `GET /topic/with-difficulty-levels` (changed), `POST /topic` (changed) | BE-06, BE-25 |

### C.3 Student

| Method and path | Ticket |
|---|---|
| `GET /adaptive-assessment/student/modules/:moduleId/assessment` | BE-26 |
| `POST /adaptive-assessment/student/assessments/:id/start` | BE-27 |
| `PUT /adaptive-assessment/student/assessments/:id/answers/:questionId` | BE-28 |
| `POST /adaptive-assessment/student/assessments/:id/violations` | BE-30 |
| `POST /adaptive-assessment/student/assessments/:id/submit` | BE-31 |
| `GET /adaptive-assessment/student/assessments/:id/result` | BE-32 |
| `GET /adaptive-assessment/student/assessments/:id/questions/:questionId/explanation` | BE-32, decision 31 |
| `GET /adaptive-assessment/student/modules/:moduleId/grade` | BE-34 |

### C.4 The assessment object

Returned by `GET /adaptive-assessment/assessments/:id`.

```json
{
  "id": 15,
  "bootcampId": 1040, "moduleId": 896, "chapterId": 6702,
  "title": "JS Functions & Async — Adaptive Check",
  "objective": "…", "expectedOutcomes": "…",
  "questionsPerSet": 20,
  "isBaseline": true,
  "status": "scheduled", "displayStatus": "scheduled", "locked": false,
  "wizardStep": 6,
  "topics": [ { "topicId": 1, "topicName": "Functions & Closures" } ],
  "distribution": [ { "topicId": 1, "topicName": "Functions & Closures",
                      "easy": 2, "medium": 4, "hard": 2 } ],
  "levelSignal": [ { "chapterId": 6701, "title": "Module Assessment",
                     "type": "assessment", "weightage": 50 } ],
  "pool": { "status": "built", "builtAt": "…", "setCount": 6, "common": 8, "unique": 12,
            "mixPerSet": { "easy": 6, "medium": 9, "hard": 5 },
            "sets": [ { "id": 61, "levelCode": "A+" }, { "id": 62, "levelCode": "A" },
                      { "id": 63, "levelCode": "B" }, { "id": 64, "levelCode": "C" },
                      { "id": 65, "levelCode": "D" }, { "id": 66, "levelCode": "E" } ] },
  "settings": { "passingPercentage": 60, "timeLimitMinutes": 45,
                "proctoring": { "copyPaste": true, "tabChange": true, "maxViolations": 3 } },
  "schedule": { "startDatetime": "2026-10-10T10:00:00+05:30",
                "endDatetime": "2026-10-14T18:00:00+05:30" },
  "visibility": "current",
  "savedBy": { "id": 12, "name": "…" }, "savedAt": "…",
  "questionsAddedSinceSave": 0
}
```

### C.5 Error codes

| Code | HTTP | When |
|---|---|---|
| `ORG_CONTEXT_REQUIRED` | 400 | A super admin sent no org |
| `ORG_NOT_FOUND` | 404 | The org does not exist |
| `ORG_MISMATCH` | 403 | The module or assessment is in another org |
| `MODULE_NOT_ELIGIBLE` | 409 | BE-04. No longer returned (decision 30) |
| `ASSESSMENT_NOT_FOUND` | 404 | Missing or deleted |
| `ASSESSMENT_LIVE_LOCKED` | 409 | An edit after it went live |
| `DISTRIBUTION_TOTAL_MISMATCH` | 409 | The table does not add up to the questions per set |
| `LEVEL_SIGNAL_INVALID` | 400 | BE-08 |
| `POOL_SHORT` | 409 | With `details.shortages` |
| `POOL_NOT_BUILT` | 409 | Not built, or stale |
| `SETTINGS_INCOMPLETE` | 409 | With `details.missing` |
| `SCHEDULE_END_REQUIRED`, `SCHEDULE_END_BEFORE_START`, `SCHEDULE_END_IN_PAST`, `SCHEDULE_START_IN_PAST` | 400 | BE-14 |
| `BELOW_ASSESSMENT_MINIMUM` | 400 | BE-10 |
| `GENERATION_NOT_FINISHED`, `GENERATION_NOT_FAILED`, `GENERATION_NO_GAPS` | 409 | BE-21, BE-22 |
| `QUESTION_IN_USE` | 409 | With `details.usedIn` |
| `TOPIC_EXISTS` | 409 | With the existing topic's id |
| `NOT_ENROLLED` | 403 | The student is not in the bootcamp |
| `ASSESSMENT_NOT_OPEN`, `ASSESSMENT_ENDED` | 409 | Start outside the window |
| `ATTEMPT_NOT_FOUND`, `ATTEMPT_NOT_SUBMITTED`, `ATTEMPT_ALREADY_SUBMITTED`, `ATTEMPT_TIME_UP` | 404 / 409 | BE-27 to BE-32 |
| `QUESTION_NOT_IN_SET` | 400 | BE-28; the explanation, BE-32 |
| `VALIDATION_FAILED` | 400 | A body or path value is wrong; `details.fields` names each |
| `NOT_SIGNED_IN` | 401 | The token carries no user id |
| `STAFF_ONLY` | 403 | A student called a staff route |
| `ORG_CHOICE_NOT_ALLOWED` | 403 | `?orgId=` from someone who is not a super admin (questions and topic routes) |
| `MODULE_NOT_FOUND` | 404 | The module does not exist |
| `CHAPTER_NOT_IN_MODULE` | 400 | BE-05 |
| `TOPIC_NOT_FOUND`, `TOPIC_REPEATED` | 400 | A topic id is not in the org's list, is listed twice, or two topics share a name |
| `DISTRIBUTION_MISSING` | 409 | Build before any table was saved |
| `POOL_MIX_MISMATCH` | 409 | A built set did not match the table; nothing is stored |
| `LEVEL_SIGNAL_INVALID` | 409 | From the build, when the saved level signal is wrong (400 when saving). A missing one is allowed (decision 30) |
| `SETTINGS_INVALID` | 400 | Proctoring is on with no violation limit |
| `SCHEDULE_START_REQUIRED`, `SCHEDULE_END_INVALID` | 400 | BE-14 |
| `NOT_SCHEDULED` | 409 | Change schedule on an assessment that is not scheduled |
| `CONFIRMATION_REQUIRED` | 400 | Delete without `{ "confirm": true }` |
| `TOPIC_IN_USE` | 409 | With `details.questions` and `details.assessments` |
| `GENERATION_REQUEST_NOT_FOUND` | 404 | Not the caller's request |
| `REPLACE_NOT_SUPPORTED` | 409 | Replace on a set the wizard built. No longer returned (decision 32) |
| `REPLACEMENT_MISMATCH` | 400 | Replace on a set the wizard built, with a question of another topic or difficulty. With `details.topicName` and `details.difficulty` (decision 32) |

---

## Appendix D. Open decisions

Each has a default. Work follows the default unless someone decides otherwise.

| # | Question | Default |
|---|---|---|
| **D1** | The three fix branches are not merged. Build on top of them, or wait? | Build on top of all three (BE-37). |
| **D2** | May the migration runner accept `CREATE TABLE IF NOT EXISTS` and `ADD COLUMN IF NOT EXISTS`? | Yes. Its row-count guard is untouched. The alternative is a hand-run SQL file per environment. |
| **D3** | A new route prefix, or change `/ai-assessment` in place? | New prefix, so the current frontend keeps working until the new one ships. |
| **D4** | **How is the module grade calculated?** The design shows the number and its sources, not the formula. | The plain average of the student's percentage in every graded item of the module they have a result in. |
| **D5** | The design's sample levels (78% is Set A, 54% is Set D) do not match the bands in the database (A is 80 to 89, B is 70 to 79, D is below 60). | Keep the bands in the `levels` table. Treat the sample as illustration. |
| **D6** | "Same topic list as Question Bank." Zuvy's own list (`zuvy_tags`) is shared by all orgs; the eval list is per org. | The eval `topic` table is the list for Zuvy Eval questions, generation and adaptive assessments. Merging with Zuvy's list is Zuvy-side work. |
| **D7** | Objective and Expected Outcome are text areas; the columns hold 255 characters. | Refuse longer text with a clear message. Widening the columns changes existing columns and needs its own hand-run SQL. |
| **D8** | When is a student's set chosen? | When they start, from their results at that moment. |
| **D9** | What does a Coding Problem chapter score? Zuvy stores only whether a submission was accepted. | 100 when any submission was accepted, 0 when they submitted and none was. |
| **D10** | Can the current assessment be deleted? The design shows no bin on its row. | Allowed before it goes live and after it ends. Refused while live. |
| **D11** | Does "Publish Now" need an end time? | Optional. |
| **D12** | The allowance for a submit in flight at the deadline. | 30 seconds. |
| **D13** | Should Review offer replacing a question? The design has no such control. | **Decided 17 December 2026: yes** (decision 32), until the assessment goes live, with a question of the same topic and difficulty that no set of it holds. |
| **D14** | Which Zuvy chapter type is the "Adaptive Assessment" chapter? Zuvy's code uses types 1 to 8 and 10; none is for it. | The eval server takes the chapter id from the client and does not depend on its type. The Zuvy team should confirm. |
| **D15** | "Latest 3 graded chapters": chapters have no created date. | Latest by position in the module, then by id. |
| **D16** | "One at a time" and "Bulk upload" in Create New MCQ: do they create Zuvy Eval questions, or Zuvy's own bank questions? | Zuvy's own. `POST /questions` already creates one Zuvy Eval question if it is needed. |
| **D17** | An assessment that has ended still counts as the most recently saved one. If an older assessment of the module is still open, students see the ended one's "closed" card and cannot start the older one. Should the older one come back? | No: it stays as built. "Students only see the most recent one" is read literally, and an older version does not reappear by itself. To reopen the older one, save it again. Raised by the audit of 3 December 2026; awaiting the product owner. |
| **D18** | **The app talked to the database over one shared connection** (a single `pg.Client`). Two requests that overlap in time shared it, so a transaction of one was not isolated from the other: row locks and advisory locks did not make them take turns, and a rollback in one could undo the other's writes. Seen on a real Postgres: two violations reported at the same moment both failed and neither was recorded; a save and a submit sent together lost the saved answer; two instructors creating at once both got a Baseline. Older than the redesign; it affected the earlier flow's transactions too. | **Done, 3 December 2026.** The provider uses a pool (decision 28). On one shared connection 8 of the 12 overlapping-request tests fail; over the pool all 12 pass. One thing to watch after deploying: the server now holds up to `DB_POOL_MAX` connections instead of one. |

---

## Appendix E. Work outside this repo

**Frontend**

- Every screen in the design.
- Times shown in IST; the countdown; the "Closes in 3 days 8 hours" text.
- Detecting tab changes and copy-paste, and reporting each one.
- Listening for or polling the generation badge; carrying the "return to assessment" link.
- The banner "saved another version 2 minutes after yours", from the list's `supersededBy`.

**Zuvy main backend**

- The Adaptive Assessment chapter in the curriculum, its "Scheduled" tag, and the student sidebar's "Opens …", "Ends …", "Completed", "Ended …" lines.
- **Add a Quiz chapter** and **Edit Module Assessment**.
- The Question Bank page, including the **Show Zuvy Eval Questions** toggle and the "One at a time" and "Bulk upload" tabs.
- One topic list across Zuvy's bank and Zuvy Eval, if wanted (D6).
- The copy of the eval code inside `zuvy-server` gets none of this unless it is ported.
