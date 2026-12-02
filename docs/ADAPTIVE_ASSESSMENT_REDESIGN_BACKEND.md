# Adaptive Assessment redesign: what changes in the backend

**Source:** `Adaptive Assessment Workflow Redesign.pdf` (28 pages), read in full on 2 Dec 2026.
**Scope:** `zuvy-eval-server` only. Work that belongs to the frontend or to the Zuvy main backend is listed in [section 9](#9-work-outside-this-repo).
**Status:** plan. Nothing in here is built yet unless a line says "exists today".

How to read this:

- [Section 1](#1-the-changes-in-short) is the summary.
- [Section 2](#2-screen-by-screen) walks every page and every button of the design and says what the backend must do for it.
- [Section 3](#3-rules-and-formulas) pins down the numbers, so frontend and backend compute the same thing.
- [Sections 4 to 6](#4-data-model-changes) are the concrete changes: tables, endpoints, existing code.
- [Section 7](#7-decisions-needed) lists what the design leaves open. Each has a recommended default.
- [Section 8](#8-build-order) is the order to build in.

---

## 1. The changes, in short

| # | Today | New design |
|---|---|---|
| 1 | One assessment per chapter. `POST /ai-assessment` updates the existing one. | Many adaptive assessments per module. Students see only the most recently saved one. Older ones are kept for reporting. |
| 2 | "Baseline" means the first assessment in the **bootcamp**, and it gets a single set. | "Baseline" is only a tag on the first adaptive assessment in the **module**. It is admin-only and it still gets all 6 sets. |
| 3 | The instructor picks topics and a total. The server decides the mix. | The instructor edits a **topic × difficulty** table per set. The server proposes one, checks it against the bank and reports exactly what is short. |
| 4 | Each level's set has its own difficulty mix (A+ is 75% hard, E is 80% easy). | Every set has the **same** topic and difficulty mix. Sets differ in which questions they hold. |
| 5 | Sets are built by vector search on topic, not limited to the org. | Sets are built from the org's own question bank, by topic and difficulty, so the counts shown are the counts used. |
| 6 | No link between "not enough questions" and generation. | "Generate missing questions" opens AI generation pre-filled with the shortage, and returns the instructor to the saved draft afterwards. |
| 7 | A generation request is a set of queue jobs. Nothing records what was asked for or what came back. | A generation request is a record with a status (generating, completed, completed with gaps, failed), shown as a badge on every admin page, with retry and "generate the remaining N". |
| 8 | A student's level comes from their last adaptive assessment in the bootcamp. | A student's level comes from their results in chosen graded chapters of **this module**, with weights that add up to 100%. No results means Set C. |
| 9 | No pass mark, time limit or proctoring. | Passing %, time limit, copy-paste and tab-change tracking, auto-submit after N violations. |
| 10 | Schedule: end time optional, not checked. | Publish now, schedule (start and end required) or save as draft. The server re-checks the schedule when the button is clicked. Editing locks once live. |
| 11 | No delete for assessments. Deleting a bank question removes it everywhere, including students' answers. | Assessments are soft-deleted: grades and attempts are kept and show as "Assessment deleted". A question used in an assessment cannot be deleted. |
| 12 | The student gets questions and submits once. Nothing is stored until submit. | Start, timer, save each answer, violations logged, auto-submit, pass or fail, and clear states: scheduled, open, completed, ended. |
| 13 | No module-level grade. | A module grade per student, for admins (a table) and for the student (a card). |
| 14 | No per-attempt report. | A submissions list and a per-student page with score, result, start and submit times, and the proctoring log. |

Three branches are already pushed and not merged: `fix/staff-only-endpoints`, `fix/submit_score_integrity`, `chore/question_set_freshness`. The redesign depends on the first two (role checks and trustworthy scoring) and reuses parts of the third (per-student question order). See [decision D1](#7-decisions-needed).

---

## 2. Screen by screen

"Exists" means the backend can serve it today. "Partly" means something close exists and must change. "Missing" means new work.

### 2.1 Page 1: cannot create yet (eligibility)

The Adaptive Assessment chapter shows "You can't create an adaptive assessment in this module yet" until the module meets **any one** of:

- it has a **Quiz** or **Coding Problem** chapter, or
- it has an **Assessment** chapter with at least one MCQ or coding problem. An assessment with only open-ended questions does not count, and the page says so by name.

Buttons "Add a Quiz chapter" and "Edit Module Assessment" are navigation in the Zuvy app.

| Needs | Status |
|---|---|
| `GET` eligibility for a module: `eligible`, and for each of the two requirements `met`, the chapters found, and the reason when not met (including "only has open-ended questions" with the chapter's title). | Missing |

### 2.2 Page 2: step 1, Details

A 6-step wizard: **Details → Topics & Level signal → Build pool → Review → Settings → Publish**. Badge "Not created yet" until the first save.

- Banner: "This will be the Baseline assessment for this module", shown when this is the module's first adaptive assessment.
- Fields, all required: **Assessment Name**, **Objective**, **Expected Outcome**, **MCQs per Assessment / Set** (20 in the example). Help text: "Each of the 6 sets gets this many questions — 40% common, 60% unique."
- Buttons: **Cancel**, **Next: Topics & Level signal**.

| Needs | Status |
|---|---|
| Create a draft assessment in a module without replacing an existing one. | Partly. `POST /ai-assessment` updates the chapter's existing assessment instead. |
| Tell the client whether a new assessment would be the Baseline, before it is created. | Missing |
| Store `isBaseline` per assessment, decided per module at creation. | Missing. Baseline is worked out per bootcamp at mapping time. |
| Update the details of a draft. | Missing as its own call |

### 2.3 Pages 3 and 4: step 2, Topics & Level signal

**Select topics.** Chips with a count each ("Functions & Closures 47"). "Same topic list as Question Bank. Counts include only your organization's questions." A topic with 0 questions can stay selected: "Error Handling has no questions yet. You can keep it selected and generate questions for it." Link: **Manage topics**.

**Shortage box**, when the bank cannot fill the pool: "Not enough questions to build 6 sets — 28 short. The pool needs 80 questions. Here's exactly what's missing:" then one line per topic and difficulty, for example "Async/Await & Promises · Medium — needs 13, has 9 (4 short)". Button **Generate missing questions**. "Your progress here is saved. You'll come straight back after generating."

**Question Distribution.** A table: Topic | Easy | Medium | Hard | Per set | status. Each cell has − and + and shows "needs N · has M". Each row shows "Enough" or "N short". Footer "Total per set 20 / 20". Button **Reset to proposed**. Text: "Proposed from availability. Change any number — each topic and difficulty is checked against the pool." and "Per set: 8 common (shared by all 6 sets) + 12 unique. For each topic and difficulty, the pool needs common + 6 × unique — 80 questions in total."

**Level signal.** "Each student gets one of the 6 sets (A+, A, B, C, D, E) from their results in this module. Students with no results in this module get Set C." Then "Count these chapters toward a student's level": "We've selected the latest 3 graded chapters in this module. Weightage must add up to 100%." Each row is a checkbox, the chapter name and type (Assessment, Coding Problem, Quiz), and a % input. Example: 50 / 30 / 20. Footer "Total 100%".

**Buttons:** **Back**, **Generate Assessment**. The second is disabled while short: "Resolve the 28-question shortage to continue."

**Page 4** is the same screen after generation: a toast "Questions generated", a banner "Your draft was restored, and the shortage is covered. Kept as you left it: name, objective, expected outcome, 20 MCQs per set, and your distribution edits. 28 new questions are now available.", updated counts, every row "Enough", and a topic created during generation ("Async Iterators 0") now in the chip list.

| Needs | Status |
|---|---|
| Topic list with per-difficulty counts for the org. | Exists: `GET /topic/with-difficulty-levels`. |
| A proposed distribution for the chosen topics and set size ([rule 3.3](#33-the-proposed-distribution)). | Missing |
| A check of any distribution: per cell `needs`, `has`, `short`; per topic status; totals; the common and unique split ([rule 3.2](#32-what-the-pool-needs)). | Missing |
| Save the draft's topics, distribution and level signal, so leaving and returning restores them. | Missing. Only `poolTopics` is stored. |
| The graded chapters of the module, with the latest 3 pre-selected and default weights. | Missing |
| Validate that weights add up to 100. | Missing |
| A ready-made generation request for the shortage (topics and counts), linked to this assessment. | Missing |
| After generation: whether the shortage is now covered, and how many new questions arrived. | Missing |

### 2.4 Page 5: step 3, Build pool

"Building your question pool. This usually takes under a minute. Keep this page open." Three steps tick off: "Picked 8 common questions for every set", "Assigning 12 unique questions to each set (A+, A, B, C, D, E)", "Checking difficulty mix per set". Button **Review sets**.

| Needs | Status |
|---|---|
| Build the 6 sets from the saved distribution: common questions once, unique questions per set, no question twice, same mix in every set. Refuse with the shortage list if the bank is short. | Partly. `POST /ai-assessment/map-questions` builds sets, but from vector search and with per-level difficulty quotas. |
| Report the result of each of the three steps. | Missing |
| The assessment gets its number ("Assessment #15") shown from here on. | Exists: the row id. |

### 2.5 Page 6: step 4, Review

Header badges "Assessment #15" and "Baseline". Four tiles: **Sets 6**, **Questions per set 20**, **Common / Unique 8 / 12**, **Mix per set 6 Easy · 9 Medium · 5 Hard**. Tabs **Set A+ | Set A | Set B | Set C | Set D | Set E**.

Per set: "Set A+", "Set # 61", "For students performing strongest in this module", "IDs are visible to admins only". Then "Common questions · 8 — same in all 6 sets" and "Unique to Set A+ · 12". Each question shows its number, text, topic, difficulty and "Answer: …" (the text of the correct option). "Show 4 more" and "Show 8 more" expand the lists. Buttons **Back**, **Next: Settings**.

There is no replace or regenerate control on this page.

| Needs | Status |
|---|---|
| The sets with questions, common first then unique, with topic, difficulty and the correct option's text. | Partly: `GET /ai-assessment/:id/question-sets` returns sets and questions with `options` and `correctOption`. Needs the summary tiles, the answer text, sets ordered A+ to E and the common and unique grouping. |
| Set ids in A+ → E order (#61 is A+, #66 is E). | Partly. Today sets are created E first, so ids run the other way. |

### 2.6 Page 7: step 5, Settings

- **Passing % / Cutoff**: "Students who score at or above this pass the assessment." Example 60.
- **Time limit**: Hour and Minute dropdowns. "Students see a countdown during the attempt. When it reaches zero, the attempt is submitted." Example 0 hours 45 minutes.
- **Manage Proctoring Settings**: toggles **Copy Paste** and **Tab Change**; **Auto-submit after [3] violations**: "Every violation is logged in the submission report, and the attempt is submitted once this limit is reached."
- Buttons **Back**, **Next: Publish**.

| Needs | Status |
|---|---|
| Store and validate passing %, time limit, the two toggles and the violation limit. | Missing |

### 2.7 Page 8: step 6, Publish

Tabs **Publish Now | Schedule for Future | Save as Draft**. "All times in IST". Schedule needs **Start Date and Time** and **End Date and Time**, both required. "Dates before the start date are unavailable." Warning "Add an end date and time to schedule." Buttons **Cancel**, **Schedule Assessment**. "The schedule is checked again when you click. If the end time has passed by then, publishing is blocked."

| Needs | Status |
|---|---|
| Publish now, schedule, save as draft. | Partly: `POST /:id/publish`, `/:id/schedule`, `/:id/draft` exist. |
| Server checks at click time: sets are built, settings are complete, end is after start, end is in the future, start is not in the past for a schedule. A clear error for each. | Missing. Today the times are stored as sent. |
| Record who saved and when (for the list page). | Missing |

### 2.8 Page 9: the assessment page after scheduling

Badges **Scheduled**, **Baseline**, **Assessment #15**. Buttons **View sets**, **Change schedule**. A status line **Draft — Scheduled — Published**. "Goes live on 10 Oct, 10:00 AM IST. You can change the schedule until then. Editing is locked once it goes live." "What students see: The chapter, marked "Opens 10 Oct, 10:00 AM IST". They can't start it yet."

Two cards. **Schedule**: Starts, Ends, Time limit. **Assessment**: Sets "6 · Set #61 to #66 (A+ to E)", Questions per set "20 · 8 common + 12 unique", Passing % "60%", Topics, Proctoring "Copy Paste, Tab Change", Auto-submit "After 3 violations". Link **All adaptive assessments in this module →**.

| Needs | Status |
|---|---|
| One call returning all of the above for an assessment. | Missing |
| Change the schedule while it has not gone live. Refuse afterwards. | Missing |
| Refuse edits and rebuilds once live. | Missing. Re-mapping a live assessment is allowed today and clears its sets. |

### 2.9 Page 10: all adaptive assessments in this module

"Students only see the most recent one. Older ones keep their results for reporting." Button **+ New adaptive assessment**. A banner when someone else saved after you: "Riya Sharma saved another version 2 minutes after yours. Both are saved. Riya's is newer, so it's now the one students see. Yours is kept and hidden from students."

Table columns **Assessment | Status | Students | Saved | Actions**:

- Name, number (#16), a "(v2)" suffix when the name repeats, the Baseline tag, and one line of: "Current — visible to students", "Hidden from students — a newer version was saved", or "Ended — results kept for reporting".
- Status badge (Scheduled, Published) with "Opens 10 Oct, 10:00 AM IST" or "Ended 20 Sep, 6:00 PM IST".
- Students: "—" or "42 attempted".
- Saved: who ("You" or a name) and when.
- Actions: **Open**, **Submissions**, delete (bin icon). The current assessment's row has no bin in the design.

| Needs | Status |
|---|---|
| List a module's assessments with everything above, newest first. | Partly: `GET /ai-assessment?moduleId=` returns raw rows only. |
| Decide which one is current ([rule 3.7](#37-which-assessment-students-see)). | Missing |
| Attempt counts per assessment. | Missing |
| Who saved, and when. | Missing |

### 2.10 Page 11: delete

"Delete this adaptive assessment? "JS Fundamentals Checkpoint" will be removed for admins and students. It can't be undone." A green note: "42 students attempted it. Their module grades are kept. Their attempts will show as "Assessment deleted" in reports." A checkbox "I understand this assessment will be deleted". For a Baseline: "This is the Baseline for this module. The Baseline tag goes with it." Buttons **Cancel**, **Delete assessment**.

| Needs | Status |
|---|---|
| Delete an assessment so it disappears for admins and students, while attempts and grades stay. | Missing. There is no delete endpoint. |
| Require the confirmation. | Missing |
| Return how many grades were kept (for the toast "42 module grades were kept"). | Missing |

### 2.11 Page 12: module grades

"Module grades — JavaScript Fundamentals. A student's grade is calculated per module. It stays even when an assessment it came from is deleted." Columns **Student** (name and email) | **Module grade** (78%) | **Current level** (Set A) | **Graded from** (the chapters and assessments the grade came from, with an "Assessment deleted" tag where it applies). A student with nothing graded shows "—", "Set C · no results yet" and "No graded chapters in this module".

| Needs | Status |
|---|---|
| Per student in the module: grade, level, and the list of sources with their type and a deleted flag. | Missing |

### 2.12 Page 13: one student's submission

"Back to submissions". Student name, a badge "Auto-submitted after 3 violations", the assessment name, "Assessment #15", "Set #64 · C". Tiles **Score** "11 / 20 · 55%", **Result** "Below 60% pass mark", **Started**, **Submitted** "… (auto)". **Proctoring log** table **# | Violation | Time | Result**: "Tab change", "Copy paste attempt"; "Warning shown (1 of 3)", "Auto-submitted".

| Needs | Status |
|---|---|
| The submissions list for an assessment. | Missing |
| One student's attempt: set, score, pass or fail, start and submit times, how it was submitted, and every violation in order. | Missing. Start time, submit time and violations are not stored. |

### 2.13 Page 14: super admin error

"We couldn't load this organization's assessment data. This is usually temporary. Try again, or open the course from its organization." Buttons **Try again**, **Go to All Organizations**.

| Needs | Status |
|---|---|
| A clear, stable error when the org cannot be worked out or does not own the module, different from "not found". | Partly. Missing org is a 400 with free text. |

### 2.14 Pages 15 and 16: AI generation status badge

"Part of the admin navbar, fixed below it at the top right on every admin page while a generation job exists. Never shown to students. No counts on the badge."

| State | Text | Controls |
|---|---|---|
| **Generating** | "Generating questions with AI. You can keep working. This stays here until it finishes." | Cannot be closed. |
| **Completed** | "Questions generated. All requested questions were added to the Question Bank." | Closable. **Go back to Assessment Generation** when it was started from an assessment. |
| **Completed with gaps** | "Generated with gaps. Some questions couldn't be generated. Nothing is hidden — see exactly what's missing." | Closable. **See what's missing**. |
| **Failed** | "Generation failed. No questions were added. Your assessment draft is still saved." | Closable. **Retry**. |

"Fewer questions than requested is never shown as a plain success."

| Needs | Status |
|---|---|
| A record per generation request: who asked, for which org, what was asked per topic and difficulty, what was produced, the state, and the assessment it was started from. | Missing. Requests exist only as queue jobs. |
| "My current generation request", for the badge. | Missing |
| Dismiss a finished one. | Missing |
| Retry a failed one. | Missing |

### 2.15 Page 17: Question Bank list

"Content Bank - MCQ Questions". Buttons **Manage Topics**, **+ Create MCQ**. Filters **All Topics**, **All Difficulties**, toggle **Show Zuvy Eval Questions**, bulk button **Delete MCQs (3)**. Columns: checkbox | **Domain Name** | **Question Name** | **Topic** | **Difficulty** | **Usage** | **Actions** (view, delete). The bin is greyed out when Usage is above 0. "Items Per Page 20".

Toast after a bulk delete: "2 MCQs deleted. 1 wasn't deleted because it's used in an assessment: "Which method waits for every Promise in an array to resolve?" — used in JS Functions & Async — Adaptive Check".

| Needs | Status |
|---|---|
| List with filters and paging. | Exists: `GET /questions`. |
| `usage` per question: how many assessments use it. | Missing |
| Refuse to delete a question that is in use. | Missing. Delete removes it from every set and deletes students' answers to it. |
| Bulk delete that deletes what it can and reports each one it could not, with the assessments using it. | Missing |

### 2.16 Pages 18 and 19: Create New MCQ → Generate with AI

Tabs **One at a time | Bulk upload | Generate with AI**.

**Normal mode (page 19):** **Topic** (required; "One topic, or add more to generate them together."), **Subtopic (Optional)**, **Difficulty + Question Count** (Easy 4, Medium 4, Hard 2, "= 10 questions"), **Cognitive Level — Select One** (Remember, Understand, Apply, Analyze), **Context / Course Content (Optional)**, **Learning Objective (Optional)**. Buttons **Cancel**, **Generate 10 Questions**. The badge appears after clicking.

**Gap mode (page 18):** opened from "Generate missing questions". Banner "Filling the gap for "JS Functions & Async — Adaptive Check". Your assessment draft is saved. We've added the topics and counts it's short of. You can raise any number, but not go below what the assessment needs." **Topics** as removable chips with "Add another topic…", plus **New topic name** and **+ Add topic** ("'Async Iterators' was created. It's now in Manage Topics and every topic picker."). A table Topic | Easy | Medium | Hard | Total with a locked minimum under each cell ("min 4"). Button **Generate 28 Questions**.

| Needs | Status |
|---|---|
| Generate for several topics at once, with easy, medium and hard counts per topic. | Exists: `POST /questions/generate` with `topicConfigurations[].questionCounts`. |
| Cognitive level, subtopic, learning objective. | Exists: `bloomsLevel`, `subtopics`, `learningObjectives`. |
| Context / course content. | Partly. `focusAreas` is the nearest field. Add a named `context` field. |
| Link the request to the assessment it fills, and enforce its minimums. | Missing |
| Create a topic from here. | Exists: `POST /topic`. |

### 2.17 Pages 20 and 21: Question Bank after generation

**Covered (page 20):** banner "The shortage for JS Functions & Async — Adaptive Check is covered. Pick up where you left off." with **Go back to Assessment Generation**. New questions are at the top, each with a **New** tag.

**Gaps (page 21):** "Generated 23 of the 28 questions you asked for. These weren't generated, so "JS Functions & Async — Adaptive Check" is still short:" then per line "Error Handling · Hard — asked for 6, got 2 (4 missing)". Buttons **Generate the remaining 5**, **Go back to Assessment Generation**. "The 23 new questions are at the top of the Zuvy Eval list, marked New."

| Needs | Status |
|---|---|
| Per request: asked and got, per topic and difficulty. | Missing |
| "Generate the remaining N": a new request for exactly the gap. | Missing |
| Mark which questions are new. | Missing. Questions carry no request id. |

### 2.18 Page 22: Manage Topics

"One topic list for Question Bank, Generate with AI and Adaptive Assessments. A topic added anywhere shows up everywhere." Chips for each topic; a **New** tag on one just added, with "'Async Iterators' was added from Generate with AI a moment ago." Link **+ Add New Topic**.

| Needs | Status |
|---|---|
| One list, scoped to the org. | Partly. The eval server has one list (`topic`). Zuvy's Question Bank has its own. See [decision D6](#7-decisions-needed). |
| When a topic was created, so "New" can be shown. | Exists: `createdAt`. |

### 2.19 Pages 23 to 27: the student

| Page | State | What it shows |
|---|---|---|
| 23 | **Scheduled** | "Assessment Scheduled. Opens 10 Oct, 10:00 AM IST. Ends 14 Oct, 6:00 PM IST. The assessment will be available shortly". Tiles: Questions "20 MCQs", Time limit "45 minutes", To pass "60%". **Start Assessment** disabled. |
| 24 | **Open** | "Assessment Open. Ends 14 Oct, 6:00 PM IST. Closes in 3 days 8 hours". The same tiles. "This assessment is proctored. Switching tabs and copy-paste are tracked. After a maximum of 3 violations, your attempt is submitted automatically. Once you start, the 45-minute timer can't be paused." **Start Assessment**. |
| 25 | **In progress** | Name, "Ends 14 Oct, 6:00 PM IST", a countdown "32:15 left", **Submit**. A warning bar "Tab switch detected — 1 of 3. At 3 violations your attempt is submitted automatically." "Question 7 of 20", the question, four options, **Previous**, **Save & Next**, a 1 to 20 navigator showing which are answered. "When the timer hits 0:00, your answers are submitted automatically." |
| 26 | **Completed** | "Assessment Completed. You submitted on 11 Oct, 10:31 AM IST." "13 / 20 · 65%". "Passed · pass mark 60%". Link **View answers**. |
| 27 | **Ended, not attempted** | "This assessment has ended. It closed on 14 Oct, 6:00 PM IST and you didn't attempt it. Talk to your mentor if you think this is wrong." |

Every page says "Questions are picked to match how you've been doing in this module."

| Needs | Status |
|---|---|
| One call giving the student's state for the module's assessment, with the tiles and the proctoring text's numbers. | Missing. `GET /ai-assessment/by/studentId` lists rows, with no state, time limit or pass mark. |
| **Start**: record the start time, pick the set from the student's results, return the questions and the seconds left. | Missing. Sets are assigned to everyone at publish. |
| **Resume** after a reload: the questions, the answers saved so far, the seconds left, the violation count. | Missing |
| **Save & Next**: store one answer. | Missing. Answers are stored only at submit. |
| **Violation**: store it, return "1 of 3", submit the attempt at the limit. | Missing |
| **Submit**, by the student or by the timer. Late submissions are scored from the saved answers. | Partly: `POST /ai-assessment/submit-score`. |
| **Result**: score, percent, pass or fail, pass mark, submit time; and the answers. | Partly: `GET /ai-assessment/result` has score and answers. |
| Hide the Baseline tag and set ids from students. | Exists by omission; keep it that way. |

### 2.20 Page 28: the student's module grade

"Your grade in this module 78%. From Closures Quiz, Promises Coding Challenge and an earlier assessment." And when an assessment they took was deleted: "An assessment you took in this module was removed by your instructor. Your grade hasn't changed."

| Needs | Status |
|---|---|
| The student's own module grade, its sources (a deleted assessment named only as "an earlier assessment"), and whether one of their assessments was removed. | Missing |

---

## 3. Rules and formulas

### 3.1 Common and unique

For `N` questions per set:

- `common = round(0.4 × N)`, `unique = N − common`. For 20: 8 and 12.
- The pool holds `common + 6 × unique` different questions. For 20: 8 + 72 = **80**.

### 3.2 What the pool needs

The instructor's table gives a count `n` for every topic and difficulty (a "cell"). The counts add up to `N`.

1. **Share the common questions between the cells.** Each cell's ideal share is `n × common / N`. Give each cell the whole part of its share, then hand the remaining common questions one at a time to the cells with the largest fractional part. Ties go to the larger `n`, then to the earlier topic, then easy before medium before hard.
2. `cellCommon` is the result, and `cellUnique = n − cellCommon`.
3. **`needs = cellCommon + 6 × cellUnique`.**
4. `has` is how many questions the org's bank holds for that topic and difficulty.
5. `short = max(0, needs − has)`. A topic is "Enough" when all three of its cells are; otherwise "`sum` short". The assessment is short by the sum over all cells.

This reproduces every number on page 3:

| Cell | n | common | unique | needs |
|---|---|---|---|---|
| Functions & Closures · Easy / Medium / Hard | 2 / 4 / 2 | 1 / 1 / 1 | 1 / 3 / 1 | 7 / 19 / 7 |
| Async/Await & Promises · Easy / Medium / Hard | 2 / 3 / 2 | 1 / 1 / 1 | 1 / 2 / 1 | 7 / 13 / 7 |
| Error Handling · Easy / Medium / Hard | 2 / 2 / 1 | 1 / 1 / 0 | 1 / 1 / 1 | 7 / 7 / 6 |
| **Total** | **20** | **8** | **12** | **80** |

With the page's bank (Async Medium has 9, Async Hard has 3, Error Handling has none) the shortage is 4 + 4 + 7 + 7 + 6 = **28**, as shown.

### 3.3 The proposed distribution

"Proposed from availability." The design does not state the formula. This one reproduces the example exactly (8 / 7 / 5, split 2-4-2, 2-3-2, 2-2-1):

1. **Per topic:** weight = `0.75 × (1 / topics) + 0.25 × (topic's questions / all selected topics' questions)`. With an empty bank the second term is 0 and the split is even. Multiply by `N` and round with the largest-remainder method.
2. **Per difficulty within a topic:** 30% easy, 45% medium, 25% hard, rounded the same way.

A topic with no questions still gets a share, as Error Handling does in the design. "Reset to proposed" returns this.

### 3.4 Building the sets

Allowed only when nothing is short.

1. For each cell, take the org's questions of that topic and difficulty. Order them: questions not used by another assessment in this module first, then the rest.
2. Take `cellCommon` of them as common questions. Every set gets these.
3. For each set from A+ to E, take `cellUnique` of the rest for that set. Prefer questions whose own level tag matches the set; a question goes to one set only.
4. Check every set has exactly the table's mix. Report the three steps the page shows.

Sets are created in the order A+, A, B, C, D, E so their ids rise in that order. Positions run common first, then unique. Each student still gets their own question order.

### 3.5 The level signal and the set a student gets

- The assessment stores a list of `{ chapter, weight }`. Weights are whole numbers from 1 to 100 that add up to 100. At least one chapter.
- Default: the latest 3 graded chapters of the module by chapter order, weighted 50 / 30 / 20 from the latest back (2 chapters: 60 / 40; 1 chapter: 100).
- A student's signal is the weighted average of their percentage in those chapters. Chapters they have no result in are left out and the remaining weights are scaled up.
- The signal maps to a level through the `levels` table, as scores do today. No result in any chosen chapter means **Set C**.

### 3.6 Time and violations

- An attempt's deadline is `start + time limit`, or the assessment's end time if that comes first.
- The server decides whether a submission is in time. One that arrives after the deadline, plus a short allowance for the request in flight, is scored from the answers saved before the deadline.
- An attempt nobody submitted is closed and scored from its saved answers the first time anyone asks about it after its deadline.
- Each violation is stored with its type and time. When the count reaches the limit the server submits the attempt and marks it "auto-submitted after N violations".
- With a toggle off, violations of that type are not counted.

### 3.7 Which assessment students see

In one module, among assessments that are not deleted and are scheduled or published, the one **saved most recently** is current. The others are hidden from students. Drafts are never visible to students and never hide anything.

A student who already has an attempt on a hidden or deleted assessment keeps it, and it still counts toward their module grade.

### 3.8 Baseline

An assessment is the Baseline if, when it is created, the module has no other adaptive assessment that is not deleted. The tag is stored on the assessment, shown only to staff, and goes when the assessment is deleted. It changes nothing about how the assessment is built.

### 3.9 Deleting

- **An assessment:** marked deleted with who and when. It leaves every list. Its sets, attempts, answers and violations stay. Reports name it "Assessment deleted"; students see "an earlier assessment".
- **A bank question:** refused while any assessment that is not deleted uses it. Bulk delete removes the rest and lists what it left, with the assessments using each.

### 3.10 Where the module's data comes from

The eval server shares its database with Zuvy, so it reads these Zuvy tables directly and never writes to them. Table and column names are from Zuvy's `drizzle/schema.ts`.

**Chapter types** are `zuvy_module_chapter.topic_id`: 3 is Coding Problem, 4 is Quiz, 6 is Assessment. Zuvy's code has no chapter type for the adaptive assessment ([decision D14](#7-decisions-needed)).

**Eligibility (page 1).** For the module's chapters:

- A **Quiz** chapter counts when `topic_id = 4` and `quiz_questions` lists at least one question.
- A **Coding Problem** chapter counts when `topic_id = 3` and `coding_questions` is set.
- An **Assessment** chapter (`topic_id = 6`) counts when its `zuvy_outsourse_assessments` row (joined on `chapter_id`) has MCQs or coding problems: `total_mcq_questions > 0` or `total_coding_questions > 0`, or rows in `zuvy_outsourse_quizzes` / `zuvy_outsourse_coding_questions`. One with only `zuvy_outsourse_openEnded_questions` rows does not count and is named in the reason.

**Graded chapters (the level signal's candidates)** are the chapters that pass the three tests above. Chapters have no created date, so "latest" means highest `order`, then highest `id`.

**A student's percentage in a graded chapter:**

| Chapter | Source | Percentage | "No result" |
|---|---|---|---|
| Quiz | `zuvy_quiz_tracking` rows for the chapter and student with `assessment_submission_id IS NULL` and a chosen option; the latest row per question | Correct answers ÷ questions in the chapter. Correctness is recomputed from `zuvy_module_quiz_variants.correct_option`, as Zuvy's own quiz report does, not read from the stored `status`. | No row with a chosen option |
| Coding Problem | `zuvy_practice_code` rows for the chapter and student with `action = 'submit'` and `submission_id IS NULL` | 100 if any is `status = 'Accepted'`, otherwise 0 ([D9](#7-decisions-needed)) | No submit row |
| Assessment | `zuvy_assessment_submission` joined through `zuvy_outsourse_assessments.chapter_id`; `active = true` and `submited_at IS NOT NULL`; the latest | `percentage` (coding and MCQ marks; Zuvy leaves open-ended marks out) | No submitted row |
| Adaptive assessment | `student_assessment` in this database, `status = 1` | `percentage` | Not submitted |

**Students of a module** are `zuvy_batch_enrollments` rows for the module's bootcamp with `batch_id IS NOT NULL`, joined to `users` for name and email. This is the rule Zuvy's own reports use.

**Topics.** Zuvy's `zuvy_tags` has no org column: its tags are shared by every org. The eval server's `topic` table is per org. This is why the two lists cannot simply be one table ([D6](#7-decisions-needed)).

---

## 4. Data model changes

All changes are additive: new nullable or defaulted columns and new tables. No existing column is dropped, renamed or retyped. No existing row changes.

### 4.1 `ai_assessment`: new columns

| Column | Type | Purpose |
|---|---|---|
| `is_baseline` | boolean, default false | [Rule 3.8](#38-baseline) |
| `question_distribution` | jsonb | The saved table: `[{ topicId, topicName, easy, medium, hard }]` |
| `level_signal` | jsonb | `[{ chapterId, weightage }]` |
| `wizard_step` | integer | Furthest step reached, to reopen a draft where it was left |
| `pool_status` | varchar(16), default `'not_built'` | `not_built`, `built`, `stale` (the draft changed after the build) |
| `pool_built_at` | timestamptz | |
| `passing_percentage` | integer | 0 to 100 |
| `time_limit_minutes` | integer | |
| `proctor_copy_paste` | boolean, default false | |
| `proctor_tab_change` | boolean, default false | |
| `max_violations` | integer | |
| `created_by`, `saved_by` | integer | User ids. `saved_by` is who last published, scheduled or saved as draft |
| `saved_at` | timestamptz | Orders "most recently saved" |
| `deleted_at`, `deleted_by` | timestamptz, integer | Soft delete |

`objective` and `expected_outcomes` stay `varchar(255)`. See [decision D7](#7-decisions-needed).

### 4.2 `student_assessment`: new columns

| Column | Type | Purpose |
|---|---|---|
| `started_at`, `submitted_at`, `deadline_at` | timestamptz | The attempt's clock |
| `submission_type` | varchar(16) | `manual`, `timer`, `violations` |
| `score`, `total_questions` | integer | Stored at submit |
| `percentage` | numeric(5,2) | |
| `passed` | boolean | Against the pass mark at submit time |
| `violation_count` | integer, default 0 | |
| `level_signal_score` | numeric(5,2) | The signal that chose the set, for the record |

`status` keeps its meaning (0 not submitted, 1 submitted). "In progress" is `started_at` set and `status` 0.

### 4.3 `zuvy_questions`: new column

| Column | Type | Purpose |
|---|---|---|
| `generation_request_id` | integer | Which request produced the question: counts per request, and the "New" tag |

### 4.4 New table `question_generation_requests`

| Column | Type | Notes |
|---|---|---|
| `id` | serial | |
| `org_id`, `requested_by` | integer | |
| `status` | varchar(24) | `generating`, `completed`, `completed_with_gaps`, `failed` |
| `source_assessment_id` | integer, nullable | Set when started from "Generate missing questions" |
| `retry_of_id` | integer, nullable | For Retry and "Generate the remaining N" |
| `requested` | jsonb | `[{ topicName, easy, medium, hard }]` |
| `params` | jsonb | Cognitive level, subtopics, context, learning objective |
| `total_requested`, `total_generated` | integer | |
| `total_jobs`, `finished_jobs` | integer | To know when the request is done |
| `error` | text | |
| `dismissed_at`, `completed_at`, `created_at`, `updated_at` | timestamptz | |

What was produced per topic and difficulty is counted from `zuvy_questions.generation_request_id`, so it cannot drift from the bank.

### 4.5 New table `ai_assessment_violations`

| Column | Type | Notes |
|---|---|---|
| `id` | serial | |
| `student_assessment_id` | integer | The attempt |
| `type` | varchar(24) | `tab_change`, `copy_paste` |
| `sequence` | integer | 1, 2, 3 … within the attempt |
| `action` | varchar(24) | `warning`, `auto_submitted` |
| `occurred_at` | timestamptz | Server time |

### 4.6 How the migration is delivered

Migration `003` with `CREATE TABLE IF NOT EXISTS` and `ALTER TABLE … ADD COLUMN IF NOT EXISTS`. The runner (`scripts/apply-eval-migrations.js`) accepts only `ALTER COLUMN … DROP NOT NULL` after `001` today, so it needs to learn these two statement forms. Its row-count guard stays exactly as it is, and the two new tables join its list. See [decision D2](#7-decisions-needed).

---

## 5. API

The redesigned flow gets its own route prefix, **`/adaptive-assessment`**, on the same tables. Every `/ai-assessment` route keeps working unchanged, so the current frontend is not affected until the new one replaces it ([decision D3](#7-decisions-needed)).

All staff routes require a staff role and are limited to the caller's org. Student routes act only on the caller's own attempt.

### 5.1 Staff: wizard and lifecycle

| Method and path | Does | Design |
|---|---|---|
| `GET /adaptive-assessment/modules/:moduleId/eligibility` | The two requirements and whether a new assessment would be the Baseline | p1, p2 |
| `GET /adaptive-assessment/modules/:moduleId/assessments` | The list | p10 |
| `GET /adaptive-assessment/modules/:moduleId/graded-chapters` | Candidates for the level signal, with the default selection and weights | p3 |
| `POST /adaptive-assessment/assessments` | Create a draft (step 1) | p2 |
| `GET /adaptive-assessment/assessments/:id` | Everything about one assessment: wizard state and the summary cards | p2 to p9 |
| `PATCH /adaptive-assessment/assessments/:id/details` | Name, objective, expected outcome, questions per set | p2 |
| `POST /adaptive-assessment/assessments/:id/distribution/propose` | Proposed table for the given topics | p3 "Reset to proposed" |
| `POST /adaptive-assessment/assessments/:id/distribution/check` | Check a table without saving it | p3 − / + |
| `PUT /adaptive-assessment/assessments/:id/blueprint` | Save topics, distribution and level signal; returns the check | p3 |
| `POST /adaptive-assessment/assessments/:id/build-pool` | Build the sets. `409` with the shortage list when short | p3 "Generate Assessment", p5 |
| `GET /adaptive-assessment/assessments/:id/sets` | Review data | p6, p9 "View sets" |
| `PATCH /adaptive-assessment/assessments/:id/settings` | Pass mark, time limit, proctoring | p7 |
| `POST /adaptive-assessment/assessments/:id/publish` | `{ mode: "now" \| "schedule" \| "draft", startDatetime?, endDatetime? }` | p8 |
| `PATCH /adaptive-assessment/assessments/:id/schedule` | Change the schedule before it goes live | p9 |
| `DELETE /adaptive-assessment/assessments/:id` | Soft delete. Body `{ confirm: true }` | p11 |

### 5.2 Staff: reports

| Method and path | Does | Design |
|---|---|---|
| `GET /adaptive-assessment/modules/:moduleId/grades` | Module grades table | p12 |
| `GET /adaptive-assessment/assessments/:id/submissions` | Submissions list | p10 "Submissions" |
| `GET /adaptive-assessment/assessments/:id/submissions/:studentId` | One attempt with the proctoring log | p13 |

### 5.3 Staff: question bank and generation

| Method and path | Change | Design |
|---|---|---|
| `POST /questions/generate` | Also accepts `context`, `sourceAssessmentId`, `retryOfRequestId`. Creates a request record and returns its id. Existing fields unchanged. | p18, p19 |
| `GET /questions/generation-requests/current` | The caller's latest request that is running or not dismissed | p15 |
| `GET /questions/generation-requests/:id` | Asked and got per topic and difficulty; whether the source assessment's shortage is covered | p20, p21 |
| `POST /questions/generation-requests/:id/dismiss` | Close the badge | p15 |
| `POST /questions/generation-requests/:id/retry` | Run a failed request again | p15 |
| `POST /questions/generation-requests/:id/generate-remaining` | A new request for exactly the gap | p21 |
| `GET /questions` | Each question also has `usage` and `isNew` | p17, p20 |
| `DELETE /questions/:id` | `409` with the assessments using it, when in use | p17 |
| `POST /questions/bulk-delete` | `{ ids }` → `{ deleted, notDeleted: [{ id, question, usedIn: [...] }] }` | p17 |

### 5.4 Student

| Method and path | Does | Design |
|---|---|---|
| `GET /adaptive-assessment/student/modules/:moduleId/assessment` | State (`scheduled`, `open`, `in_progress`, `completed`, `ended`), times, tiles, proctoring numbers, result summary | p23, p24, p26, p27 |
| `POST /adaptive-assessment/student/assessments/:id/start` | Start or resume: questions, saved answers, seconds left, violations so far | p24, p25 |
| `PUT /adaptive-assessment/student/assessments/:id/answers/:questionId` | Save one answer | p25 "Save & Next" |
| `POST /adaptive-assessment/student/assessments/:id/violations` | `{ type }` → `{ count, limit, autoSubmitted }` | p25 |
| `POST /adaptive-assessment/student/assessments/:id/submit` | Submit. Accepts final answers; scored against the whole set | p25 "Submit" |
| `GET /adaptive-assessment/student/assessments/:id/result` | Score, pass or fail, submit time, answers | p26 |
| `GET /adaptive-assessment/student/modules/:moduleId/grade` | The student's module grade card | p28 |

### 5.5 Errors

Every refusal carries a stable `code` beside its message, so the frontend can choose the right screen: `ORG_CONTEXT_REQUIRED`, `ORG_MISMATCH`, `MODULE_NOT_ELIGIBLE`, `DISTRIBUTION_TOTAL_MISMATCH`, `POOL_SHORT` (with the shortage list), `POOL_NOT_BUILT`, `SETTINGS_INCOMPLETE`, `SCHEDULE_END_IN_PAST`, `SCHEDULE_END_BEFORE_START`, `ASSESSMENT_LIVE_LOCKED`, `QUESTION_IN_USE`, `NOT_ENROLLED`, `ASSESSMENT_NOT_OPEN`, `ASSESSMENT_ENDED`, `ATTEMPT_ALREADY_SUBMITTED`.

---

## 6. Changes to existing code

| Area | File | Change |
|---|---|---|
| Schema | `src/db/schema/ai-assessment.ts`, `stdAssessment.ts`, `src/questions/schema/zuvy-questions.schema.ts` | New columns from section 4 |
| Schema | new `generation-request.schema.ts`, `violation.schema.ts` | New tables |
| Migration | `migrations/003_adaptive_redesign.sql`, `scripts/apply-eval-migrations.js` | Section 4.6 |
| Pool maths | new `src/adaptive-assessment/pool-plan.util.ts` | Rules 3.1 to 3.3, as pure functions |
| Set building | new `pool-builder.service.ts` | Rule 3.4. Replaces vector search for the new flow. `ai-assessment.mapping.*` stays for the old routes. |
| Wizard and lifecycle | new `adaptive-assessment.controller.ts`, `adaptive-assessment.service.ts` | Section 5.1 |
| Zuvy data | new `module-content.service.ts`, `src/db/schema/zuvy-readonly.schema.ts` | Reads the module's chapters and students' results from the shared database, read-only ([rule 3.10](#310-where-the-modules-data-comes-from)): eligibility, graded chapters, level signal, module grade. The schema file declares only the Zuvy columns it reads. |
| Reports | new `reports.service.ts` | Section 5.2 |
| Generation | `src/questions/questions.service.ts`, `questions.processor.ts`, `questions.controller.ts` | Create and update the request record; stamp `generation_request_id`; decide the final state from what was really inserted |
| Question bank | `src/questions/questions.crud.service.ts` | `usage`, `isNew`, guarded delete, bulk delete |
| Student | new `attempt.service.ts`, `student.controller.ts` | Section 5.4. Reuses the whole-set scoring from `fix/submit_score_integrity` and the per-student order from `chore/question_set_freshness`. |
| Publishing | `ai-assessment.crud.service.ts` | Unchanged for old routes. The new publish does the checks of section 2.7 and no longer assigns sets to every student. |
| Roles | `src/auth/staff.guard.ts` (from `fix/staff-only-endpoints`) | Used on every staff route |

---

## 7. Decisions needed

Each has a default. The build follows the default unless told otherwise.

| # | Question | Default |
|---|---|---|
| **D1** | The three open branches are not merged. Build on top of them, or wait? | Build the redesign branch on top of all three, so it has role checks and whole-set scoring from the start. Merging them first keeps the redesign PR smaller. |
| **D2** | May the migration runner accept `CREATE TABLE IF NOT EXISTS` and `ADD COLUMN IF NOT EXISTS` for eval tables? | Yes. Both only add structure; the row-count guard is untouched. The alternative is a hand-run SQL file per environment, as was done for earlier column additions. |
| **D3** | New route prefix, or change `/ai-assessment` in place? | New prefix. The current frontend keeps working until the new one ships, then the old routes are removed. |
| **D4** | **How is the module grade calculated?** The design shows the number and its sources but no formula. | The plain average of the student's percentage in every graded item of the module they have a result in: Quiz chapters, Coding Problem chapters, Assessment chapters, and adaptive assessments (including deleted ones). "Current level" is that grade's band. The set for a given assessment uses that assessment's own level signal (rule 3.5). |
| **D5** | The design's sample levels (78% is Set A, 54% is Set D) do not match the seeded bands (A is 80 to 89, B is 70 to 79, D is below 60). | Keep reading bands from the `levels` table. Treat the sample numbers as illustrations. Change the seed if product wants different cut-offs. |
| **D6** | "Same topic list as Question Bank": Zuvy's Question Bank has its own topic list. Which is the one list? | The eval server's `topic` table is the list for Zuvy Eval questions, generation and adaptive assessments, and the Question Bank page reads it when "Show Zuvy Eval Questions" is on. Merging it with Zuvy's own list is Zuvy-side work. |
| **D7** | Objective and Expected Outcome are text areas, but the columns hold 255 characters. | Refuse longer text with a clear message for now. Widening the columns is a change to existing columns and needs its own hand-run SQL. |
| **D8** | When is a student's set chosen? | When they start, from their results at that moment. This also covers students who joined after the assessment was created. |
| **D9** | What does a Coding Problem chapter score, as a percentage? Zuvy stores only whether a submission was accepted. | 100 when any of the student's submissions was accepted, 0 when they submitted and none was. No submission is no result. |
| **D10** | Can the current assessment be deleted? The design shows no bin on its row. | Allowed while it has not gone live. Refused while it is live. Allowed again once it has ended. |
| **D11** | Does "Publish Now" need an end time? The design marks it required only for scheduling. | Optional for "now". |
| **D12** | The time allowance for a submit in flight at the deadline. | 30 seconds for the timer. The existing 5 minutes after the assessment's end time stays. |
| **D13** | Should the Review step offer replacing a question? The design has no such control. | No. `PUT /questions/:id/replace` stays available on the old routes. |
| **D14** | Which chapter type is the "Adaptive Assessment" chapter? Zuvy's code uses chapter types 1 to 8 and 10, and none is for it. | The eval server takes the chapter id from the client, as today, and does not depend on its type. It treats only types 3, 4 and 6 as graded chapters. The Zuvy team should confirm which type the adaptive chapter uses. |
| **D15** | "Latest 3 graded chapters": chapters have no created date. | Latest by position in the module (`order`), then by id. |

---

## 8. Build order

Each phase is a branch that can be reviewed and tested by itself.

| Phase | Contents | Covers |
|---|---|---|
| **0** | Schema: new columns and tables, migration `003`, runner change | Section 4 |
| **1** | Pool maths as pure functions with tests: common and unique split, needs, shortage, proposal | Rules 3.1 to 3.3 |
| **2** | Wizard: eligibility, create draft, details, blueprint (propose, check, save), graded chapters and level-signal validation, assessment detail | p1 to p4 |
| **3** | Build pool and review | p5, p6 |
| **4** | Settings, publish, schedule, change schedule, live lock, list page, soft delete | p7 to p11 |
| **5** | Generation requests: record, states, badge, gaps, retry, remaining; link to the assessment | p15 to p21 |
| **6** | Question bank: usage, New, guarded delete, bulk delete | p17, p20 |
| **7** | Student attempt: state, start, save answer, violations, submit, timer, result | p23 to p27 |
| **8** | Level signal at start, module grade (staff and student), submissions and the proctoring log | p12, p13, p28 |
| **9** | Remove old `/ai-assessment` routes after the frontend switches | |

Phases 0 to 4 make an instructor's whole path work. Phase 5 and 6 complete the question bank. Phases 7 and 8 complete the student's path and the reports.

---

## 9. Work outside this repo

**Frontend:** every screen in the design; showing times in IST; the countdown; detecting tab changes and copy-paste and reporting them; polling or listening for the generation badge; carrying the "return to assessment" link.

**Zuvy main backend:**

- The Adaptive Assessment chapter type in the curriculum, its "Scheduled" tag in the sidebar, and the student sidebar's "Opens …", "Ends …", "Completed", "Ended …" lines.
- "Add a Quiz chapter" and "Edit Module Assessment".
- The Question Bank page itself, including the "Show Zuvy Eval Questions" toggle.
- If one topic list across Zuvy's own question bank and Zuvy Eval is wanted ([D6](#7-decisions-needed)).
- The copy of the eval code merged into `zuvy-server` gets none of this unless it is ported.
