# Adaptive Assessment Redesign: Frontend API Guide

| | |
|---|---|
| **For** | Frontend developers building the redesigned Adaptive Assessment screens |
| **Backend** | `zuvy-eval-server`, branch `dev` |
| **Design** | *Adaptive Assessment Workflow Redesign.pdf*, 28 pages. "p3" below means page 3 of it. |
| **Updated** | 16 December 2026 |

Every response in this guide is a real response from the server. They were captured by running the whole flow with the design's own example: the module "JavaScript Fundamentals", the assessment "JS Functions & Async — Adaptive Check", three topics, and a shortage of 28 questions. Long lists are cut short and say how many items were left out.

## What changed on 16 December 2026

If you read the version of 4 December, these are the differences:

| Change | Section |
|---|---|
| **New route:** `GET /adaptive-assessment/student/assessments/:id/questions/:questionId/explanation`, why a question's correct option is right. Given right after the student submits | 7.6 |
| **An adaptive assessment needs no other chapter.** Any module can have one. `eligibility` always answers `eligible: true` with no requirements, and `MODULE_NOT_ELIGIBLE` is no longer returned. The p1 screen is never reached | 3.2 |
| **The level signal is optional** for every assessment. With no chapter counted, every student gets Set C | 3.4 |

The explanation sample in 7.6 shows the response as the server builds it; the part after the first line is written by the AI and is shortened here.

## What changed on 4 December 2026

If you read the version of 3 December, these are the differences:

| Change | Section |
|---|---|
| **New route:** `POST /adaptive-assessment/assessments/:id/end`, to end a live assessment now | 4.1 |
| **The result page:** which answers were right is held back until the assessment has ended. Check the new field `answersVisible` | 7.6 |
| A topic that has questions, or is selected by an assessment, can no longer be renamed | 6.3 |
| Each count in the distribution table is at most 200 | 3.4 |
| A submit entry with no `selectedOption` leaves the saved answer as it was | 7.5 |
| A token that Zuvy has logged out is refused | 1.1 |
| Some earlier routes no longer exist, and `GET /ai-assessment` is for staff only | 1.6 |

The two result samples in 7.6 were not captured again: they are the response captured on 3 December with the new field as the server now returns it.

## How this guide is arranged

- **Section 1** is the rules that apply to every call. Read it once.
- **Section 2** lists every route on one page, by design page.
- **Sections 3 to 7** go through the screens in the order a person uses them: what to call when the page opens, what each button calls, what comes back, and which refusals to handle.
- **Section 8** is reference: the assessment object, every status value, every error code.
- **Section 9** is a checklist for a first end-to-end pass.

---

## 1. Rules for every call

### 1.1 Base URL and sign-in

- The routes are on the same server as today's eval API.
- Send the Zuvy token on every call: `Authorization: Bearer <token>`.
- **Staff routes** need one of the roles `super_admin`, `admin`, `instructor`, `ops`. A student token gets `403` with code `STAFF_ONLY`.
- **Student routes** take any signed-in user. The student is always the user of the token. There is no student id to send.
- **A token that Zuvy has logged out is refused** with `401`, as an expired one is, and with no `code`: sign the user in again. It can take up to a minute after the logout to take effect here.

### 1.2 The organisation

The organisation comes from the token. Nothing needs to be sent.

A **super admin's** token has no organisation, so add `?orgId=<id>` to every staff call: the `/adaptive-assessment`, `/questions` and `/topic` routes alike.

| Code | HTTP | Meaning | Show |
|---|---|---|---|
| `ORG_CONTEXT_REQUIRED` | 400 | A super admin sent no `orgId` | The "couldn't load this organization's assessment data" page (p14), with **Go to All Organizations** |
| `ORG_NOT_FOUND` | 404 | That organisation does not exist | The same page |
| `ORG_MISMATCH` | 403 | The module or assessment belongs to another organisation | The same page, with **Try again** |

### 1.3 Errors

Every refusal has the same shape. **Branch on `code`**, never on `message`. `message` is written for a person and can be shown as it is when a screen has nothing more specific. `details` is different for each code and is described where the code appears.

A body that fails validation (`400`):

```json
{
  "statusCode": 400,
  "code": "VALIDATION_FAILED",
  "message": "passingPercentage: passingPercentage must not be greater than 100",
  "details": {
    "fields": [
      "passingPercentage: passingPercentage must not be greater than 100",
      "proctoring: proctoring should not be null or undefined",
      "proctoring: proctoring must be an object"
    ]
  }
}
```

A refusal that carries data for the screen (`409`):

```json
{
  "statusCode": 409,
  "code": "POOL_SHORT",
  "message": "Not enough questions to build the sets.",
  "details": {
    "shortages": [
      {
        "topicName": "Async/Await & Promises",
        "difficulty": "medium",
        "needs": 13,
        "has": 9,
        "short": 4
      },
      {
        "topicName": "Async/Await & Promises",
        "difficulty": "hard",
        "needs": 7,
        "has": 3,
        "short": 4
      },
      {
        "topicName": "Error Handling",
        "difficulty": "easy",
        "needs": 7,
        "has": 0,
        "short": 7
      },
      {
        "topicName": "Error Handling",
        "difficulty": "medium",
        "needs": 7,
        "has": 0,
        "short": 7
      },
      {
        "topicName": "Error Handling",
        "difficulty": "hard",
        "needs": 6,
        "has": 0,
        "short": 6
      }
    ],
    "totalShort": 28
  }
}
```

Values are not converted between types. Send numbers as numbers and booleans as booleans: `"20"` where `20` is expected is a `VALIDATION_FAILED`.

### 1.4 Dates and times

- **Sending:** ISO 8601 with its zone, such as `2026-10-10T10:00:00+05:30` or `2026-10-10T04:30:00.000Z`. A time without a zone is refused.
- **Receiving:** always ISO 8601 in UTC, such as `2026-10-10T04:30:00.000Z`. Convert to the user's zone for display.
- **Countdowns:** use `secondsLeft` from the server, not the device's clock.

### 1.5 Ids shown on screen

- "Assessment #15" is the assessment's `id`.
- "Set # 61" is a set's `id`. Set ids rise from A+ to E.
- Students are never sent a set id, a level, or the Baseline tag.

### 1.6 The earlier API

The `/ai-assessment/*` routes still serve assessments made the earlier way. The two do not mix:

- An assessment made with the routes in this guide is invisible to the earlier routes.
- An assessment made the earlier way is not in the new list and cannot be opened, edited or started through these routes.
- Module grades count attempts from both.

Do not call an earlier route from a new screen.

Some earlier routes, none of which the client called, were removed on 4 December 2026:

- `POST /ai-assessment/submit`. The student's submit, `POST /ai-assessment/submit-score`, is unchanged.
- `POST /ai-assessment/audio` and `GET /storage/audio/:studentId/:assessmentId`.
- `POST /llm`.
- Everything under `/questions-by-llm`.

`GET /ai-assessment` is now for staff only, and lists the assessments of the caller's own organisation. A super admin sees every organisation's.

### 1.7 Live updates

The existing socket.io connection (signed in with the token) carries one new event:

| Event | Payload | Do |
|---|---|---|
| `generation:updated` | `{ "id": 204, "status": "completed" }` | Refetch `GET /questions/generation-requests/current` |

Polling that route every few seconds while a request is `generating` works as well.

---

## 2. Every route at a glance

### Instructor: wizard and lifecycle

| Page | Route | For |
|---|---|---|
| p10 | `GET /adaptive-assessment/modules/:moduleId/assessments` | The module's list |
| p2 | `GET /adaptive-assessment/modules/:moduleId/eligibility` | Will the new one be the Baseline (any module can have one) |
| p2 | `POST /adaptive-assessment/assessments` | Step 1: create the draft |
| p2 | `PATCH /adaptive-assessment/assessments/:id/details` | Step 1: edit the details |
| all | `GET /adaptive-assessment/assessments/:id` | One assessment, in full |
| p3 | `GET /topic/with-difficulty-levels` | Topic chips with counts |
| p3 | `GET /adaptive-assessment/modules/:moduleId/graded-chapters` | Chapters for the level signal |
| p3 | `POST /adaptive-assessment/assessments/:id/distribution/propose` | "Reset to proposed" |
| p3 | `POST /adaptive-assessment/assessments/:id/distribution/check` | needs / has / short |
| p3 | `PUT /adaptive-assessment/assessments/:id/blueprint` | Save the table and level signal |
| p5 | `POST /adaptive-assessment/assessments/:id/build-pool` | "Generate Assessment" |
| p6, p9 | `GET /adaptive-assessment/assessments/:id/sets` | Review sets, "View sets" |
| p7 | `PATCH /adaptive-assessment/assessments/:id/settings` | Pass mark, time limit, proctoring |
| p8 | `POST /adaptive-assessment/assessments/:id/publish` | Publish now, schedule, save as draft |
| p9 | `PATCH /adaptive-assessment/assessments/:id/schedule` | "Change schedule" |
| not in the design | `POST /adaptive-assessment/assessments/:id/end` | End a live assessment now |
| p11 | `DELETE /adaptive-assessment/assessments/:id` | Delete |

### Instructor: reports

| Page | Route | For |
|---|---|---|
| p12 | `GET /adaptive-assessment/modules/:moduleId/grades` | Module grades |
| p10 | `GET /adaptive-assessment/assessments/:id/submissions` | Submissions list |
| p13 | `GET /adaptive-assessment/assessments/:id/submissions/:studentId` | One submission and its proctoring log |

### AI generation

| Page | Route | For |
|---|---|---|
| p18, p19 | `POST /questions/generate` | Start a generation |
| p15, p16 | `GET /questions/generation-requests/current` | The badge |
| p15 | `POST /questions/generation-requests/:id/dismiss` | Close the badge |
| p15 | `POST /questions/generation-requests/:id/retry` | "Retry" |
| p20, p21 | `GET /questions/generation-requests/:id` | "See what's missing" |
| p21 | `POST /questions/generation-requests/:id/generate-remaining` | "Generate the remaining N" |

### Question Bank and topics

| Page | Route | For |
|---|---|---|
| p17 | `GET /questions` | The list, with Usage and New |
| p17 | `GET /questions/:id` | View one |
| p17 | `DELETE /questions/:id` | Delete one |
| p17 | `POST /questions/bulk-delete` | "Delete MCQs (3)" |
| p22 | `GET /topic` | Topic list |
| p18, p22 | `POST /topic` | "+ Add topic" |
| p22 | `PATCH /topic/:id` | Rename, edit |
| p22 | `POST /topic/:id/subtopics` | Add a subtopic |
| p22 | `DELETE /topic/:id` | Delete a topic |

### Student

| Page | Route | For |
|---|---|---|
| p23 to p27 | `GET /adaptive-assessment/student/modules/:moduleId/assessment` | The assessment card |
| p24, p25 | `POST /adaptive-assessment/student/assessments/:id/start` | Start, and resume after a reload |
| p25 | `PUT /adaptive-assessment/student/assessments/:id/answers/:questionId` | "Save & Next" |
| p25 | `POST /adaptive-assessment/student/assessments/:id/violations` | A tab switch or copy-paste |
| p25 | `POST /adaptive-assessment/student/assessments/:id/submit` | "Submit", and the timer reaching zero |
| p26 | `GET /adaptive-assessment/student/assessments/:id/result` | "View answers" |
| not in the design | `GET /adaptive-assessment/student/assessments/:id/questions/:questionId/explanation` | Why a question's correct option is right |
| p28 | `GET /adaptive-assessment/student/modules/:moduleId/grade` | Module grade |

---

## 3. Instructor: making an assessment

### 3.1 Opening the module's Adaptive Assessment chapter (p10)

Call the list. With nothing in it, show the empty state and **+ New adaptive assessment**.

**`GET /adaptive-assessment/modules/:moduleId/assessments`**

```json
{
  "moduleId": 896,
  "moduleName": "JavaScript Fundamentals",
  "assessments": [
    {
      "id": 3,
      "title": "JS Functions & Async — Adaptive Check",
      "version": 2,
      "isBaseline": false,
      "status": "draft",
      "displayStatus": "draft",
      "visibility": "draft",
      "startDatetime": null,
      "endDatetime": null,
      "attempted": 0,
      "savedBy": { "id": 12, "name": "Riya Sharma" },
      "savedByMe": true,
      "savedAt": "2026-12-03T10:13:19.018Z",
      "canDelete": true,
      "supersededBy": null
    },
    {
      "id": 2,
      "title": "JS Functions & Async — Adaptive Check",
      "version": 1,
      "isBaseline": false,
      "status": "scheduled",
      "displayStatus": "scheduled",
      "visibility": "current",
      "startDatetime": "2026-12-06T05:00:00.000Z",
      "endDatetime": "2026-12-10T13:00:00.000Z",
      "attempted": 0,
      "savedBy": { "id": 12, "name": "Riya Sharma" },
      "savedByMe": true,
      "savedAt": "2026-12-03T10:13:18.867Z",
      "canDelete": true,
      "supersededBy": null
    },
    {
      "id": 1,
      "title": "JS Fundamentals Checkpoint",
      "version": 1,
      "isBaseline": true,
      "status": "published",
      "displayStatus": "published",
      "visibility": "hidden_newer_saved",
      "startDatetime": "2026-12-03T10:13:16.815Z",
      "endDatetime": "2026-12-07T13:00:00.000Z",
      "attempted": 2,
      "savedBy": { "id": 12, "name": "Riya Sharma" },
      "savedByMe": true,
      "savedAt": "2026-12-03T10:13:16.815Z",
      "canDelete": false,
      "supersededBy": {
        "id": 2,
        "savedBy": { "id": 12, "name": "Riya Sharma" },
        "savedAt": "2026-12-03T10:13:18.867Z"
      }
    }
  ]
}
```

The list is newest save first.

| Field | Use |
|---|---|
| `id` | "Assessment #2" |
| `version` | Shown as "(v2)" when above 1: the second assessment in the module with the same name |
| `isBaseline` | The **Baseline** badge |
| `displayStatus` | `draft`, `scheduled`, `published` or `ended`. Use this, not `status` |
| `visibility` | The line under the name. See below |
| `startDatetime`, `endDatetime` | "Opens …" / "Ended …" |
| `attempted` | "42 attempted" |
| `savedBy`, `savedAt`, `savedByMe` | The Saved column |
| `canDelete` | Enables the bin. `false` while the assessment is live |
| `supersededBy` | Set on a row that a newer save has hidden. See below |

`visibility`:

| Value | Line to show |
|---|---|
| `current` | "Current — visible to students" |
| `hidden_newer_saved` | "Hidden from students" |
| `ended` | "Ended — results kept" |
| `draft` | Draft |

**Students see one assessment per module: the most recently saved one that is scheduled or published.** In the sample, assessment #2 was scheduled after the Baseline went live, so #2 is `current` although it has not opened yet, and the live Baseline is `hidden_newer_saved`.

**The banner** "Riya Sharma saved another version 2 minutes after yours. Both are saved. Riya's is newer, so it's now the one students see." Show it when a row has `savedByMe: true` and `supersededBy` is not null. `supersededBy.savedBy.name` and `supersededBy.savedAt` give the name and the time.

Row actions: **Open** goes to the assessment (section 4.1; a draft opens in the wizard at its `wizardStep`), **Submissions** to section 4.4, the bin to section 4.2.

### 3.2 "+ New adaptive assessment" (p1, p2)

**`GET /adaptive-assessment/modules/:moduleId/eligibility`**

```json
{
  "moduleId": 896,
  "moduleName": "JavaScript Fundamentals",
  "eligible": true,
  "requirements": [],
  "wouldBeBaseline": true
}
```

- **Any module can have an adaptive assessment** (since 10 December 2026). It needs no quiz, coding or assessment chapter beside it, so `eligible` is always `true` and `requirements` is always empty. The p1 screen, "You can't create an adaptive assessment in this module yet", is never shown.
- `wouldBeBaseline: true`: show the Baseline banner on step 1. The first adaptive assessment in a module is its Baseline: **it has one set, which every student takes, and no level signal.** Every later assessment in the module has six sets.

### 3.3 Step 1: Details (p2)

**`POST /adaptive-assessment/assessments`** → `201`

```json
{
  "moduleId": 896,
  "chapterId": 6702,
  "title": "JS Functions & Async — Adaptive Check",
  "objective": "Check functions, closures and asynchronous JavaScript",
  "expectedOutcomes": "Learners can write and debug asynchronous code",
  "questionsPerSet": 20
}
```

| Field | Rule |
|---|---|
| `moduleId` | The module |
| `chapterId` | The module's Adaptive Assessment chapter |
| `title`, `objective`, `expectedOutcomes` | Required, at most 255 characters each |
| `questionsPerSet` | A whole number from 5 to 200 |

This always creates a new assessment. It never overwrites one. The response is the assessment object (section 8.1):

```json
{
  "id": 2,
  "bootcampId": 1040,
  "moduleId": 896,
  "chapterId": 6702,
  "title": "JS Functions & Async — Adaptive Check",
  "objective": "Check functions, closures and asynchronous JavaScript",
  "expectedOutcomes": "Learners can write and debug asynchronous code",
  "questionsPerSet": 20,
  "isBaseline": false,
  "status": "draft",
  "displayStatus": "draft",
  "locked": false,
  "wizardStep": 1,
  "topics": [],
  "distribution": [],
  "levelSignal": [],
  "pool": {
    "status": "not_built",
    "builtAt": null,
    "setCount": 6,
    "common": 0,
    "unique": 0,
    "mixPerSet": { "easy": 0, "medium": 0, "hard": 0 },
    "sets": []
  },
  "settings": {
    "passingPercentage": null,
    "timeLimitMinutes": null,
    "proctoring": { "copyPaste": false, "tabChange": false, "maxViolations": null }
  },
  "schedule": { "startDatetime": null, "endDatetime": null },
  "visibility": "draft",
  "savedBy": { "id": 12, "name": "Riya Sharma" },
  "savedByMe": true,
  "savedAt": null,
  "questionsAddedSinceSave": 0
}
```

Keep `id`. Every later call uses it.

| Code | HTTP | Meaning |
|---|---|---|
| `VALIDATION_FAILED` | 400 | A field is missing, too long or the wrong type. `details.fields` names each |
| `CHAPTER_NOT_IN_MODULE` | 400 | `chapterId` is not a chapter of `moduleId` |
| `MODULE_NOT_ELIGIBLE` | 409 | No longer returned (since 10 December 2026): any module can have one |
| `MODULE_NOT_FOUND` | 404 | No such module |

**Coming back to step 1:** `PATCH /adaptive-assessment/assessments/:id/details` with any of `title`, `objective`, `expectedOutcomes`, `questionsPerSet`. It returns the assessment object.

**Reopening a draft:** `GET /adaptive-assessment/assessments/:id`. `wizardStep` (1 to 6) is the furthest step reached; open the wizard there.

### 3.4 Step 2: Topics and level signal (p3, p4)

When the step opens, make three calls.

**1. `GET /topic/with-difficulty-levels`** for the topic chips. "Functions & Closures 47" is `name` and `total`. A topic with no questions is returned with zeros and can be selected. Optional query: `search`, `id`, `limit`, `offset`.

```json
[
  {
    "id": 1,
    "name": "JavaScript Basics",
    "createdAt": "2026-12-03T10:13:16.169Z",
    "total": 32,
    "difficultyLevel": { "easy": 12, "medium": 12, "hard": 8 }
  },
  {
    "id": 2,
    "name": "Functions & Closures",
    "createdAt": "2026-12-03T10:13:16.169Z",
    "total": 47,
    "difficultyLevel": { "easy": 14, "medium": 22, "hard": 11 }
  },
  {
    "id": 3,
    "name": "Async/Await & Promises",
    "createdAt": "2026-12-03T10:13:16.169Z",
    "total": 22,
    "difficultyLevel": { "easy": 10, "medium": 9, "hard": 3 }
  },
  {
    "id": 4,
    "name": "Error Handling",
    "createdAt": "2026-12-03T10:13:16.169Z",
    "total": 0,
    "difficultyLevel": { "easy": 0, "medium": 0, "hard": 0 }
  }
]
```

**2. `GET /adaptive-assessment/modules/:moduleId/graded-chapters`** for the level signal. Skip this call, and hide that part of the page, when the assessment `isBaseline`.

For every other assessment **the level signal is optional**: the instructor may count chapters toward the level, or none. With none counted, every student gets Set C, as a student with no results always did. A module with no graded chapter returns `"chapters": []`; hide the level signal part then, and say that every student will get Set C.

```json
{
  "chapters": [
    {
      "chapterId": 6701,
      "title": "Module Assessment",
      "type": "assessment",
      "order": 4,
      "selected": true,
      "weightage": 50
    },
    {
      "chapterId": 6690,
      "title": "Promises Coding Challenge",
      "type": "coding_problem",
      "order": 3,
      "selected": true,
      "weightage": 30
    },
    {
      "chapterId": 6688,
      "title": "Closures Quiz",
      "type": "quiz",
      "order": 2,
      "selected": true,
      "weightage": 20
    }
  ]
}
```

Chapters come latest first. The latest three are `selected` with the weights 50 / 30 / 20 (two chapters: 60 / 40; one: 100). `type` is `quiz`, `coding_problem` or `assessment`.

**3. `GET /adaptive-assessment/assessments/:id`** for what was saved before: `distribution`, `levelSignal`, and `questionsAddedSinceSave`.

#### Choosing topics, and "Reset to proposed"

**`POST /adaptive-assessment/assessments/:id/distribution/propose`** → `200`

```json
{ "topicIds": [2, 3, 4] }
```

It returns a proposed table and that table's check:

```json
{
  "distribution": [
    { "topicId": 2, "topicName": "Functions & Closures", "easy": 2, "medium": 4, "hard": 2 },
    {
      "topicId": 3,
      "topicName": "Async/Await & Promises",
      "easy": 2,
      "medium": 3,
      "hard": 2
    },
    { "topicId": 4, "topicName": "Error Handling", "easy": 2, "medium": 2, "hard": 1 }
  ],
  "check": {
    "sets": 6,
    "questionsPerSet": 20,
    "totalPerSet": 20,
    "totalMatches": true,
    "common": 8,
    "unique": 12,
    "poolSize": 80,
    "mixPerSet": { "easy": 6, "medium": 9, "hard": 5 },
    "topics": [
      {
        "topicId": 2,
        "topicName": "Functions & Closures",
        "perSet": 8,
        "status": "enough",
        "short": 0,
        "cells": {
          "easy": { "perSet": 2, "needs": 7, "has": 14, "short": 0 },
          "medium": { "perSet": 4, "needs": 19, "has": 22, "short": 0 },
          "hard": { "perSet": 2, "needs": 7, "has": 11, "short": 0 }
        }
      },
      {
        "topicId": 3,
        "topicName": "Async/Await & Promises",
        "perSet": 7,
        "status": "short",
        "short": 8,
        "cells": {
          "easy": { "perSet": 2, "needs": 7, "has": 10, "short": 0 },
          "medium": { "perSet": 3, "needs": 13, "has": 9, "short": 4 },
          "hard": { "perSet": 2, "needs": 7, "has": 3, "short": 4 }
        }
      },
      {
        "topicId": 4,
        "topicName": "Error Handling",
        "perSet": 5,
        "status": "short",
        "short": 20,
        "cells": {
          "easy": { "perSet": 2, "needs": 7, "has": 0, "short": 7 },
          "medium": { "perSet": 2, "needs": 7, "has": 0, "short": 7 },
          "hard": { "perSet": 1, "needs": 6, "has": 0, "short": 6 }
        }
      }
    ],
    "shortages": [
      {
        "topicId": 3,
        "topicName": "Async/Await & Promises",
        "difficulty": "medium",
        "needs": 13,
        "has": 9,
        "short": 4
      },
      {
        "topicId": 3,
        "topicName": "Async/Await & Promises",
        "difficulty": "hard",
        "needs": 7,
        "has": 3,
        "short": 4
      },
      {
        "topicId": 4,
        "topicName": "Error Handling",
        "difficulty": "easy",
        "needs": 7,
        "has": 0,
        "short": 7
      },
      {
        "topicId": 4,
        "topicName": "Error Handling",
        "difficulty": "medium",
        "needs": 7,
        "has": 0,
        "short": 7
      },
      {
        "topicId": 4,
        "topicName": "Error Handling",
        "difficulty": "hard",
        "needs": 6,
        "has": 0,
        "short": 6
      }
    ],
    "totalShort": 28,
    "canBuild": false,
    "generationPrefill": [
      {
        "topicId": 3,
        "topicName": "Async/Await & Promises",
        "easy": 0,
        "medium": 4,
        "hard": 4
      },
      { "topicId": 4, "topicName": "Error Handling", "easy": 7, "medium": 7, "hard": 6 }
    ]
  }
}
```

#### The − and + buttons

**`POST /adaptive-assessment/assessments/:id/distribution/check`** → `200`. Send the table as it stands; nothing is saved. Call it after each change, with a short debounce.

```json
{
  "distribution": [
    { "topicId": 2, "easy": 2, "medium": 4, "hard": 2 },
    { "topicId": 3, "easy": 2, "medium": 3, "hard": 2 },
    { "topicId": 4, "easy": 2, "medium": 2, "hard": 1 }
  ]
}
```

Each of `easy`, `medium` and `hard` is a whole number from 0 to 200. More than that is a `VALIDATION_FAILED`, here and in the table sent to `PUT …/blueprint`.

It returns the same `check` object as above. Everything on the step is drawn from it:

| On the page | From |
|---|---|
| "needs 13 · has 9" under a cell | `topics[].cells.medium.needs` and `.has` |
| "Enough" or "8 short" on a row | `topics[].status` (`enough` or `short`) and `topics[].short` |
| "Total per set 20 / 20" | `totalPerSet` / `questionsPerSet`; `totalMatches` says whether they agree |
| "Per set: 8 common (shared by all 6 sets) + 12 unique … 80 questions in total" | `common`, `sets`, `unique`, `poolSize` |
| The red box "Not enough questions to build 6 sets — 28 short" and its lines | `totalShort`, and one line per entry of `shortages` |
| **Generate Assessment** enabled | `canBuild` |
| The counts **Generate missing questions** opens with | `generationPrefill` |

For a Baseline the same object describes one set: nothing is common, and each cell needs exactly its own count.

```json
{
  "sets": 1,
  "questionsPerSet": 20,
  "totalPerSet": 20,
  "totalMatches": true,
  "common": 0,
  "unique": 20,
  "poolSize": 20,
  "mixPerSet": { "easy": 6, "medium": 9, "hard": 5 },
  "totalShort": 0,
  "canBuild": true
}
```

#### Saving

**`PUT /adaptive-assessment/assessments/:id/blueprint`** → `200`

```json
{
  "distribution": [
    { "topicId": 2, "easy": 2, "medium": 4, "hard": 2 },
    { "topicId": 3, "easy": 2, "medium": 3, "hard": 2 },
    { "topicId": 4, "easy": 2, "medium": 2, "hard": 1 }
  ],
  "levelSignal": [
    { "chapterId": 6701, "weightage": 50 },
    { "chapterId": 6690, "weightage": 30 },
    { "chapterId": 6688, "weightage": 20 }
  ]
}
```

- The rows of `distribution` are the selected topics. A selected topic with no questions yet is a row of zeros.
- Leave `levelSignal` out for a Baseline. For every other assessment it is optional: left out or empty, every student gets Set C; sent, it is checked.
- **A table that is short, or does not add up, is saved all the same**, so nothing typed is lost. Only the build insists on a table that works.

The response is `{ "assessment": <the assessment object>, "check": <the check object> }`.

Call it in three places: on **Generate Assessment** (before the build), on **Generate missing questions** (before opening the dialog), and on **Back** (to keep the edits).

| Code | HTTP | Meaning |
|---|---|---|
| `LEVEL_SIGNAL_INVALID` | 400 | Weights not adding up to 100, a weight outside 1 to 100, a chapter listed twice, or a chapter that is not a graded chapter of this module. `message` is ready to show |
| `TOPIC_NOT_FOUND` | 400 | A `topicId` is not in the organisation's list. `details.topicIds` |
| `TOPIC_REPEATED` | 400 | A topic is listed twice, or two selected topics have the same name |
| `ASSESSMENT_LIVE_LOCKED` | 409 | The assessment is live or has ended |

```json
{
  "statusCode": 400,
  "code": "LEVEL_SIGNAL_INVALID",
  "message": "Weightage must add up to 100%. It adds up to 80%.",
  "details": {
    "problems": ["Weightage must add up to 100%. It adds up to 80%."]
  }
}
```

### 3.5 Step 3: Building the pool (p5)

**`POST /adaptive-assessment/assessments/:id/build-pool`** → `200`, no body.

The call returns when the sets are built; it usually takes well under a second. Show the "Building your question pool" screen while it is in flight.

```json
{
  "assessmentId": 2,
  "steps": [
    { "key": "common_picked", "done": true, "count": 8 },
    { "key": "unique_assigned", "done": true, "perSet": 12 },
    {
      "key": "mix_checked",
      "done": true,
      "mixPerSet": { "easy": 6, "medium": 9, "hard": 5 }
    }
  ],
  "sets": [
    { "id": 2, "levelCode": "A+" },
    { "id": 3, "levelCode": "A" },
    // … 4 more
  ]
}
```

| Line on the screen | From |
|---|---|
| "Picked 8 common questions for every set" | `steps[0].count` |
| "Assigning 12 unique questions to each set (A+, A, B, C, D, E)" | `steps[1].perSet` |
| "Checking difficulty mix per set" | `steps[2].mixPerSet` |

A Baseline builds one set, with no level:

```json
{
  "assessmentId": 1,
  "steps": [
    { "key": "common_picked", "done": true, "count": 0 },
    { "key": "unique_assigned", "done": true, "perSet": 20 },
    {
      "key": "mix_checked",
      "done": true,
      "mixPerSet": { "easy": 6, "medium": 9, "hard": 5 }
    }
  ],
  "sets": [
    { "id": 1, "levelCode": null }
  ]
}
```

| Code | HTTP | Meaning | Do |
|---|---|---|---|
| `POOL_SHORT` | 409 | The bank no longer covers the table. `details.shortages`, `details.totalShort` | Go back to step 2 and show the shortage |
| `DISTRIBUTION_MISSING` | 409 | No table was saved | Go back to step 2 |
| `DISTRIBUTION_TOTAL_MISMATCH` | 409 | The table does not add up to the questions per set | Go back to step 2 |
| `LEVEL_SIGNAL_INVALID` | 409 | The saved level signal is not valid. Rare: it is checked when it is saved | Go back to step 2 |
| `ASSESSMENT_LIVE_LOCKED` | 409 | The assessment is live or has ended | |

### 3.6 Step 4: Review sets (p6)

**`GET /adaptive-assessment/assessments/:id/sets`**

```json
{
  "summary": {
    "sets": 6,
    "questionsPerSet": 20,
    "common": 8,
    "unique": 12,
    "mixPerSet": { "easy": 6, "medium": 9, "hard": 5 }
  },
  "sets": [
    {
      "id": 2,
      "levelCode": "A+",
      "common": [
        {
          "position": 1,
          "questionId": 33,
          "question": "Functions & Closures: sample easy question 1",
          "topicName": "Functions & Closures",
          "difficulty": "easy",
          "options": {
            "1": "First option",
            "2": "Second option",
            "3": "Third option",
            "4": "Fourth option"
          },
          "correctOption": 1,
          "answer": "First option"
        },
        {
          "position": 2,
          "questionId": 47,
          "question": "Functions & Closures: sample medium question 1",
          "topicName": "Functions & Closures",
          "difficulty": "medium",
          "options": {
            "1": "First option",
            "2": "Second option",
            "3": "Third option",
            "4": "Fourth option"
          },
          "correctOption": 1,
          "answer": "First option"
        },
        // … 6 more
      ],
      "unique": [
        {
          "position": 9,
          "questionId": 34,
          "question": "Functions & Closures: sample easy question 2",
          "topicName": "Functions & Closures",
          "difficulty": "easy",
          "options": {
            "1": "First option",
            "2": "Second option",
            "3": "Third option",
            "4": "Fourth option"
          },
          "correctOption": 1,
          "answer": "First option"
        },
        // … 11 more
      ]
    },
    {
      "id": 3,
      "levelCode": "A",
      "common": [
        {
          "position": 1,
          "questionId": 33,
          "question": "Functions & Closures: sample easy question 1",
          "topicName": "Functions & Closures",
          "difficulty": "easy",
          "options": {
            "1": "First option",
            "2": "Second option",
            "3": "Third option",
            "4": "Fourth option"
          },
          "correctOption": 1,
          "answer": "First option"
        },
        {
          "position": 2,
          "questionId": 47,
          "question": "Functions & Closures: sample medium question 1",
          "topicName": "Functions & Closures",
          "difficulty": "medium",
          "options": {
            "1": "First option",
            "2": "Second option",
            "3": "Third option",
            "4": "Fourth option"
          },
          "correctOption": 1,
          "answer": "First option"
        },
        // … 6 more
      ],
      "unique": [
        {
          "position": 9,
          "questionId": 35,
          "question": "Functions & Closures: sample easy question 3",
          "topicName": "Functions & Closures",
          "difficulty": "easy",
          "options": {
            "1": "First option",
            "2": "Second option",
            "3": "Third option",
            "4": "Fourth option"
          },
          "correctOption": 1,
          "answer": "First option"
        },
        // … 11 more
      ]
    },
    // … 4 more
  ]
}
```

- `summary` is the four tiles: Sets, Questions per set, Common / Unique, Mix per set.
- One tab per entry of `sets`, A+ first. `id` is "Set # 2".
- `common` is the same list in every set. `unique` is the set's own.
- `answer` is the text of the correct option, ready for "Answer: …".
- **Show 4 more** is done in the page: the whole list is in the response.
- A Baseline returns one set with `levelCode: null` and an empty `common` list.

`409 POOL_NOT_BUILT` when the pool has not been built, or was built and then made out of date by an edit. `details.poolStatus` is `not_built` or `stale`.

### 3.7 Step 5: Settings (p7)

**`PATCH /adaptive-assessment/assessments/:id/settings`** → `200`, returns the assessment object.

```json
{
  "passingPercentage": 60,
  "timeLimitMinutes": 45,
  "proctoring": { "copyPaste": true, "tabChange": true, "maxViolations": 3 }
}
```

| Field | Rule |
|---|---|
| `passingPercentage` | A whole number from 0 to 100 |
| `timeLimitMinutes` | Hours and minutes as minutes: 1 to 1439 |
| `proctoring` | Always send the object, with both toggles |
| `proctoring.maxViolations` | 1 to 50. Required when either toggle is on. When both are off it is ignored |

With a toggle on and no limit (`400`):

```json
{
  "statusCode": 400,
  "code": "SETTINGS_INVALID",
  "message": "Say after how many violations the attempt is submitted.",
  "details": {
    "fields": ["proctoring.maxViolations"]
  }
}
```

### 3.8 Step 6: Publish (p8)

**`POST /adaptive-assessment/assessments/:id/publish`** → `200`, returns the assessment object.

| Tab | Body |
|---|---|
| **Publish Now** | `{ "mode": "now" }`, or with an end: `{ "mode": "now", "endDatetime": "2026-10-14T18:00:00+05:30" }` |
| **Schedule for Future** | `{ "mode": "schedule", "startDatetime": "2026-10-10T10:00:00+05:30", "endDatetime": "2026-10-14T18:00:00+05:30" }`. Both are required |
| **Save as Draft** | `{ "mode": "draft" }` |

"The schedule is checked again when you click": the server checks the times against its own clock at that moment. The checks run in this order, and the first that fails is returned.

| Code | HTTP | Meaning |
|---|---|---|
| `POOL_NOT_BUILT` | 409 | Build the pool first. `details.poolStatus` |
| `SETTINGS_INCOMPLETE` | 409 | Step 5 is not finished. `details.missing` lists what |
| `SCHEDULE_START_REQUIRED` | 400 | Scheduling with no start |
| `SCHEDULE_END_REQUIRED` | 400 | Scheduling with no end: "Add an end date and time to schedule" |
| `SCHEDULE_END_INVALID` | 400 | The end is not a time |
| `SCHEDULE_START_IN_PAST` | 400 | The start has passed |
| `SCHEDULE_END_IN_PAST` | 400 | The end has passed |
| `SCHEDULE_END_BEFORE_START` | 400 | The end is not after the start |

```json
{
  "statusCode": 400,
  "code": "SCHEDULE_END_REQUIRED",
  "message": "Add an end date and time to schedule."
}
```

After scheduling, the assessment object is complete. This is all of it:

```json
{
  "id": 2,
  "bootcampId": 1040,
  "moduleId": 896,
  "chapterId": 6702,
  "title": "JS Functions & Async — Adaptive Check",
  "objective": "Check functions, closures and asynchronous JavaScript",
  "expectedOutcomes": "Learners can write and debug asynchronous code",
  "questionsPerSet": 20,
  "isBaseline": false,
  "status": "scheduled",
  "displayStatus": "scheduled",
  "locked": false,
  "wizardStep": 6,
  "topics": [
    { "topicId": 2, "topicName": "Functions & Closures" },
    { "topicId": 3, "topicName": "Async/Await & Promises" },
    { "topicId": 4, "topicName": "Error Handling" }
  ],
  "distribution": [
    { "easy": 2, "hard": 2, "medium": 4, "topicId": 2, "topicName": "Functions & Closures" },
    {
      "easy": 2,
      "hard": 2,
      "medium": 3,
      "topicId": 3,
      "topicName": "Async/Await & Promises"
    },
    { "easy": 2, "hard": 1, "medium": 2, "topicId": 4, "topicName": "Error Handling" }
  ],
  "levelSignal": [
    {
      "chapterId": 6701,
      "title": "Module Assessment",
      "type": "assessment",
      "weightage": 50
    },
    {
      "chapterId": 6690,
      "title": "Promises Coding Challenge",
      "type": "coding_problem",
      "weightage": 30
    },
    { "chapterId": 6688, "title": "Closures Quiz", "type": "quiz", "weightage": 20 }
  ],
  "pool": {
    "status": "built",
    "builtAt": "2026-12-03T10:13:18.770Z",
    "setCount": 6,
    "common": 8,
    "unique": 12,
    "mixPerSet": { "easy": 6, "medium": 9, "hard": 5 },
    "sets": [
      { "id": 2, "levelCode": "A+" },
      { "id": 3, "levelCode": "A" },
      // … 4 more
    ]
  },
  "settings": {
    "passingPercentage": 60,
    "timeLimitMinutes": 45,
    "proctoring": { "copyPaste": true, "tabChange": true, "maxViolations": 3 }
  },
  "schedule": { "startDatetime": "2026-12-05T05:00:00.000Z", "endDatetime": "2026-12-09T13:00:00.000Z" },
  "visibility": "current",
  "savedBy": { "id": 12, "name": "Riya Sharma" },
  "savedByMe": true,
  "savedAt": "2026-12-03T10:13:18.867Z",
  "questionsAddedSinceSave": 0
}
```

---

## 4. Instructor: after publishing

### 4.1 The assessment page (p9)

**`GET /adaptive-assessment/assessments/:id`** returns the object shown at the end of section 3.

| On the page | From |
|---|---|
| The line Draft — Scheduled — Published | `displayStatus` |
| "Goes live on 10 Oct, 10:00 AM IST" | `schedule.startDatetime` |
| Schedule card | `schedule`, `settings.timeLimitMinutes` |
| Sets "6 · Set #61 to #66 (A+ to E)" | `pool.setCount`, `pool.sets` |
| Questions per set "20 · 8 common + 12 unique" | `questionsPerSet`, `pool.common`, `pool.unique` |
| Passing %, Proctoring, Auto-submit | `settings` |
| "What students see" | `visibility` |
| Whether editing is possible | `locked` |

**Change schedule:** `PATCH /adaptive-assessment/assessments/:id/schedule` with `{ "startDatetime": "…", "endDatetime": "…" }`. It works only while the assessment is scheduled and has not gone live: `409 NOT_SCHEDULED` for a draft, `409 ASSESSMENT_LIVE_LOCKED` once live, and the `SCHEDULE_*` codes of section 3.8.

**End now.** `POST /adaptive-assessment/assessments/:id/end`, with no body → `200`. It returns the assessment object, with `schedule.endDatetime` set to now and `displayStatus: "ended"`.

The design has no button for this. The route exists because an assessment published with no end time stays live for ever, and a live assessment can be neither edited nor deleted.

- Attempts in progress are submitted for their students at once, scored from what they had saved, with `submissionType: "timer"`.
- Once it has ended, the assessment can be deleted (4.2), and students see which answers were right (7.6).
- It cannot be undone. An ended assessment cannot be reopened or edited.
- `409 NOT_LIVE` unless `displayStatus` is `published`.

**Editing is locked once live.** When `locked` is true, every editing route returns:

```json
{
  "statusCode": 409,
  "code": "ASSESSMENT_LIVE_LOCKED",
  "message": "Editing is locked once an assessment goes live."
}
```

**Editing a scheduled assessment.** Until it goes live, steps 1 and 2 can still be edited. If the edit changes the questions per set, the table or the level signal, the sets that were built no longer match it. The assessment then **returns to draft** (`status: "draft"`, the schedule cleared, `pool.status: "stale"`). Tell the instructor to build the pool and publish again. Saving the same table again changes nothing.

### 4.2 Deleting (p11)

The dialog is filled from the list row: `attempted` for "42 students attempted it", `isBaseline` for "This is the Baseline for this module."

**`DELETE /adaptive-assessment/assessments/:id`** with a JSON body:

```json
{ "confirm": true }
```

Some HTTP clients drop the body of a DELETE unless told otherwise. With axios, pass it as `data`.

```json
{
  "deleted": true,
  "id": 3,
  "title": "JS Functions & Async — Adaptive Check",
  "attempted": 0,
  "wasBaseline": false
}
```

`title` and `attempted` are for the toast "'JS Fundamentals Checkpoint' was deleted. 42 module grades were kept."

Nothing students did is removed: their attempts, answers and grades stay, and the assessment keeps counting toward module grades.

| Code | HTTP | Meaning |
|---|---|---|
| `CONFIRMATION_REQUIRED` | 400 | `confirm` was not `true` |
| `ASSESSMENT_LIVE_LOCKED` | 409 | It is live. It can be deleted before it opens and after it ends. The row's `canDelete` says which. To delete a live one, end it first (4.1) |

### 4.3 Module grades (p12)

**`GET /adaptive-assessment/modules/:moduleId/grades`**

```json
{
  "moduleId": 896,
  "moduleName": "JavaScript Fundamentals",
  "students": [
    {
      "studentId": 502,
      "name": "Arjun Mehta",
      "email": "arjun.m@navgurukul.org",
      "grade": 55,
      "levelCode": "D",
      "noResults": false,
      "gradedFrom": [
        {
          "type": "adaptive_assessment",
          "title": "JS Fundamentals Checkpoint",
          "assessmentId": 1,
          "percentage": 55,
          "deleted": false
        }
      ]
    },
    {
      "studentId": 503,
      "name": "Meera Nair",
      "email": "meera.n@navgurukul.org",
      "grade": null,
      "levelCode": "C",
      "noResults": true,
      "gradedFrom": []
    },
    {
      "studentId": 501,
      "name": "Priya Raman",
      "email": "priya.r@navgurukul.org",
      "grade": 73.25,
      "levelCode": "B",
      "noResults": false,
      "gradedFrom": [
        { "type": "quiz", "title": "Closures Quiz", "chapterId": 6688, "percentage": 50 },
        {
          "type": "coding_problem",
          "title": "Promises Coding Challenge",
          "chapterId": 6690,
          "percentage": 100
        },
        {
          "type": "assessment",
          "title": "Module Assessment",
          "chapterId": 6701,
          "percentage": 78
        },
        {
          "type": "adaptive_assessment",
          "title": "JS Fundamentals Checkpoint",
          "assessmentId": 1,
          "percentage": 65,
          "deleted": false
        }
      ]
    }
  ]
}
```

| Column | From |
|---|---|
| Student | `name`, `email` |
| Module grade "78%" | `grade`. `null` is "—" |
| Current level "Set A" | `levelCode` |
| With nothing graded: "Set C · no results yet", "No graded chapters in this module" | `noResults: true` |
| Graded from | `gradedFrom[].title`, in order |
| "[Assessment deleted]" beside a source | `gradedFrom[].deleted: true` |

`gradedFrom[].type` is `quiz`, `coding_problem`, `assessment` or `adaptive_assessment`. The grade is the plain average of the percentages listed.

### 4.4 Submissions (p10, p13)

**`GET /adaptive-assessment/assessments/:id/submissions`** lists every student of the bootcamp, by name, including those who have not started.

```json
{
  "assessmentId": 1,
  "title": "JS Fundamentals Checkpoint",
  "passingPercentage": 60,
  "submissions": [
    {
      "studentId": 502,
      "name": "Arjun Mehta",
      "email": "arjun.m@navgurukul.org",
      "status": "submitted",
      "set": { "id": 1, "levelCode": null },
      "score": 11,
      "totalQuestions": 20,
      "percentage": 55,
      "passed": false,
      "startedAt": "2026-12-03T10:13:17.196Z",
      "submittedAt": "2026-12-03T10:13:17.548Z",
      "submissionType": "violations",
      "violationCount": 3
    },
    {
      "studentId": 503,
      "name": "Meera Nair",
      "email": "meera.n@navgurukul.org",
      "status": "not_started",
      "set": null,
      "score": null,
      "totalQuestions": null,
      "percentage": null,
      "passed": null,
      "startedAt": null,
      "submittedAt": null,
      "submissionType": null,
      "violationCount": 0
    },
    {
      "studentId": 501,
      "name": "Priya Raman",
      "email": "priya.r@navgurukul.org",
      "status": "submitted",
      "set": { "id": 1, "levelCode": null },
      "score": 13,
      "totalQuestions": 20,
      "percentage": 65,
      "passed": true,
      "startedAt": "2026-12-03T10:13:16.921Z",
      "submittedAt": "2026-12-03T10:13:17.073Z",
      "submissionType": "manual",
      "violationCount": 1
    }
  ]
}
```

- `status` is `not_started`, `in_progress` or `submitted`.
- `set` is the set the student was given; `levelCode` is `null` for a Baseline.
- `submissionType` is `manual`, `timer` (time ran out) or `violations` (auto-submitted).

**`GET /adaptive-assessment/assessments/:id/submissions/:studentId`** is the detail page.

```json
{
  "student": { "id": 502, "name": "Arjun Mehta", "email": "arjun.m@navgurukul.org" },
  "assessment": { "id": 1, "title": "JS Fundamentals Checkpoint" },
  "set": { "id": 1, "levelCode": null },
  "status": "submitted",
  "score": 11,
  "totalQuestions": 20,
  "percentage": 55,
  "passed": false,
  "passingPercentage": 60,
  "startedAt": "2026-12-03T10:13:17.196Z",
  "submittedAt": "2026-12-03T10:13:17.548Z",
  "submissionType": "violations",
  "violationLimit": 3,
  "violations": [
    {
      "sequence": 1,
      "type": "tab_change",
      "action": "warning",
      "occurredAt": "2026-12-03T10:13:17.497Z",
      "limit": 3
    },
    {
      "sequence": 2,
      "type": "copy_paste",
      "action": "warning",
      "occurredAt": "2026-12-03T10:13:17.516Z",
      "limit": 3
    },
    {
      "sequence": 3,
      "type": "tab_change",
      "action": "auto_submitted",
      "occurredAt": "2026-12-03T10:13:17.534Z",
      "limit": 3
    }
  ]
}
```

| On the page | From |
|---|---|
| "Auto-submitted after 3 violations" | `submissionType: "violations"`, `violationLimit` |
| "Set #64 · C" | `set` |
| Score "11 / 20 · 55%" | `score`, `totalQuestions`, `percentage` |
| "Below 60% pass mark" | `passed`, `passingPercentage` |
| Proctoring log rows | `violations[]`: `sequence` of `limit`, `type` (`tab_change`, `copy_paste`), `occurredAt`, `action` (`warning`, `auto_submitted`) |

`404 ATTEMPT_NOT_FOUND` for a student who has not started.

---

## 5. AI generation

### 5.1 Starting a generation (p18, p19)

**`POST /questions/generate`** → `201`

This is the request the dialog sends when it is filling an assessment's shortage (p18):

```json
{
  "topicConfigurations": [
    {
      "topicName": "Async/Await & Promises",
      "topicDescription": "Async/Await & Promises in JavaScript",
      "totalQuestions": 8,
      "questionCounts": { "easy": 0, "medium": 4, "hard": 4 }
    },
    {
      "topicName": "Error Handling",
      "topicDescription": "Error Handling in JavaScript",
      "totalQuestions": 20,
      "questionCounts": { "easy": 7, "medium": 7, "hard": 6 }
    }
  ],
  "numberOfQuestions": 28,
  "bloomsLevel": "apply",
  "learningObjectives": "Learners can handle errors in asynchronous code",
  "context": "",
  "sourceAssessmentId": 2
}
```

| Field | Rule |
|---|---|
| `topicConfigurations[]` | One entry per topic |
| `.topicName`, `.topicDescription` | The topic as in the topic list. The name is at most 255 characters |
| `.questionCounts` | `easy`, `medium`, `hard`. They must add up to `.totalQuestions` |
| `.subtopics` | Optional list of names |
| `numberOfQuestions` | The total. At most 500 in one request |
| `bloomsLevel` | The Cognitive Level: `remember`, `understand`, `apply` or `analyze` |
| `learningObjectives` | Optional text |
| `context` | Optional course content, at most 8,000 characters |
| `sourceAssessmentId` | **Only when filling an assessment's shortage.** Leave it out otherwise |

```json
{
  "message": "Question generation jobs enqueued. You are not blocked.",
  "totalJobs": 3,
  "jobIds": ["gen-1-0", "gen-1-1", "gen-1-2"],
  "generationRequestId": 1,
  "status": "generating",
  "totalRequested": 28
}
```

Keep `generationRequestId`. The request now runs in the background, and the badge (5.2) follows it.

**Filling a shortage from step 2 ("Generate missing questions"):**

1. Save the draft: `PUT …/blueprint` (section 3.4).
2. Open the dialog filled from `check.generationPrefill`. Those counts are the locked minimums ("min 4"): the instructor may raise any of them and may add topics, but may not go below them.
3. Send the request with `sourceAssessmentId`.

The server holds the request to the same minimums (`400`):

```json
{
  "statusCode": 400,
  "code": "BELOW_ASSESSMENT_MINIMUM",
  "message": "You can raise any number, but not go below what the assessment needs.",
  "details": {
    "below": [
      {
        "topicName": "Async/Await & Promises",
        "difficulty": "hard",
        "minimum": 4,
        "requested": 3
      }
    ]
  }
}
```

The ordinary dialog (p19) is the same call without `sourceAssessmentId`.

### 5.2 The badge (p15, p16)

Shown on every admin page while the signed-in person has a request to show. Never shown to students.

**`GET /questions/generation-requests/current`**

The answer is always `{ "request": … }`, with `null` inside when there is nothing to show:

```json
{ "request": null }
```

While generating:

```json
{
  "request": {
    "id": 1,
    "status": "generating",
    "startedFromAssessment": { "id": 2, "title": "JS Functions & Async — Adaptive Check" },
    "shortageCovered": null,
    "canDismiss": false,
    "canRetry": false,
    "retryOfId": null,
    "createdAt": "2026-12-03T10:13:18.114Z",
    "completedAt": null
  }
}
```

Finished, with everything generated, for a request started from an assessment:

```json
{
  "request": {
    "id": 2,
    "status": "completed",
    "startedFromAssessment": { "id": 2, "title": "JS Functions & Async — Adaptive Check" },
    "shortageCovered": true,
    "canDismiss": true,
    "canRetry": false,
    "retryOfId": 1,
    "createdAt": "2026-12-03T10:13:18.384Z",
    "completedAt": "2026-12-03T10:13:18.430Z"
  }
}
```

| `status` | Badge | Buttons |
|---|---|---|
| `generating` | "Generating questions with AI. You can keep working. This stays here until it finishes." | None. It cannot be closed |
| `completed` | "Questions generated. All requested questions were added to the Question Bank." | Close; **Go back to Assessment Generation** when `startedFromAssessment` is not null |
| `completed_with_gaps` | "Generated with gaps. Some questions couldn't be generated." | Close; **See what's missing** |
| `failed` | "Generation failed. No questions were added. Your assessment draft is still saved." | Close; **Retry** |

| Field | Use |
|---|---|
| `canDismiss` | Show the close button |
| `canRetry` | Show **Retry** |
| `startedFromAssessment` | `{ id, title }` of the assessment whose shortage this fills, or `null` |
| `shortageCovered` | `true`: "The shortage for … is covered. Pick up where you left off." `null` while generating or with no assessment |

Refetch when the page loads, when the `generation:updated` event arrives, or every few seconds while `generating`.

**Close:** `POST /questions/generation-requests/:id/dismiss` → `200`

```json
{ "id": 2, "dismissed": true }
```

`409 GENERATION_NOT_FINISHED` while it is still generating.

**Retry:** `POST /questions/generation-requests/:id/retry` → `201`. It starts a new request with the same counts and options and answers like `POST /questions/generate`. `409 GENERATION_NOT_FAILED` unless the request failed.

A request belongs to the person who started it. Anyone else's is `404 GENERATION_REQUEST_NOT_FOUND`.

### 5.3 Gaps: "See what's missing" (p20, p21)

**`GET /questions/generation-requests/:id`**

```json
{
  "id": 1,
  "status": "completed_with_gaps",
  "startedFromAssessment": { "id": 2, "title": "JS Functions & Async — Adaptive Check" },
  "shortageCovered": false,
  "canDismiss": true,
  "canRetry": false,
  "retryOfId": null,
  "createdAt": "2026-12-03T10:13:18.114Z",
  "completedAt": "2026-12-03T10:13:18.257Z",
  "totalRequested": 28,
  "totalGenerated": 23,
  "gaps": [
    {
      "topicName": "Async/Await & Promises",
      "difficulty": "hard",
      "requested": 4,
      "generated": 3,
      "missing": 1
    },
    {
      "topicName": "Error Handling",
      "difficulty": "hard",
      "requested": 6,
      "generated": 2,
      "missing": 4
    }
  ],
  "canGenerateRemaining": true,
  "remainingShortage": [
    { "topicName": "Async/Await & Promises", "difficulty": "hard", "short": 1 },
    { "topicName": "Error Handling", "difficulty": "hard", "short": 4 }
  ]
}
```

| On the page | From |
|---|---|
| "Generated 23 of the 28 questions you asked for" | `totalGenerated`, `totalRequested` |
| "Error Handling · Hard — asked for 6, got 2 (4 missing)" | Each entry of `gaps` |
| "… is still short" and what of | `shortageCovered: false`, `remainingShortage` |
| **Generate the remaining 5** | `canGenerateRemaining`; the number is the sum of `gaps[].missing` |

**`POST /questions/generation-requests/:id/generate-remaining`** → `201`. It starts a new request for exactly the gaps, with the same options and the same assessment, and answers like `POST /questions/generate`:

```json
{
  "message": "Question generation jobs enqueued. You are not blocked.",
  "totalJobs": 2,
  "jobIds": ["job-4", "job-5"],
  "generationRequestId": 2,
  "status": "generating",
  "totalRequested": 5
}
```

`409 GENERATION_NO_GAPS` when nothing is missing; `409 GENERATION_NOT_FINISHED` while it is still running.

### 5.4 "Go back to Assessment Generation" (p4)

Open the wizard at step 2 for `startedFromAssessment.id`, then:

1. `GET /adaptive-assessment/assessments/:id`. The draft is as it was left. `questionsAddedSinceSave` is the number for "28 new questions are now available."
2. `POST …/distribution/check` with the saved `distribution`. `canBuild` is now true when the shortage is covered.

```json
{
  "id": 2,
  "title": "JS Functions & Async — Adaptive Check",
  "wizardStep": 2,
  "questionsPerSet": 20,
  "distribution": [
    { "easy": 2, "hard": 2, "medium": 4, "topicId": 2, "topicName": "Functions & Closures" },
    {
      "easy": 2,
      "hard": 2,
      "medium": 3,
      "topicId": 3,
      "topicName": "Async/Await & Promises"
    },
    { "easy": 2, "hard": 1, "medium": 2, "topicId": 4, "topicName": "Error Handling" }
  ],
  "questionsAddedSinceSave": 28
}
```

---

## 6. Question Bank and topics

### 6.1 The list (p17, p20)

**`GET /questions?page=1&limit=20&topicName=Error%20Handling&difficulty=easy`**

`topicName` and `difficulty` are optional filters. `limit` is at most 100. Newest first.

```json
{
  "data": [
    {
      "id": 113,
      "orgId": 4,
      "domainName": null,
      "topicName": "Error Handling",
      "topicDescription": "Error Handling in JavaScript",
      "subtopics": null,
      "learningObjectives": null,
      "targetAudience": null,
      "focusAreas": null,
      "bloomsLevel": null,
      "questionStyle": null,
      "question": "Error Handling: generated easy question 5 (request 1)",
      "difficulty": "easy",
      "language": null,
      "options": {
        "1": "First option",
        "2": "Second option",
        "3": "Third option",
        "4": "Fourth option"
      },
      "correctOption": 1,
      "difficultyDistribution": null,
      "questionCounts": null,
      "levelId": null,
      "generationRequestId": 1,
      "createdAt": "2026-12-03T10:13:18.147Z",
      "updatedAt": "2026-12-03T10:13:18.147Z",
      "usage": 0,
      "isNew": true,
      "canDelete": true
    },
    // … 19 more
  ],
  "page": 1,
  "limit": 20,
  "total": 124,
  "totalPages": 7
}
```

| Field | Use |
|---|---|
| `usage` | The **Usage** column: how many assessments hold the question |
| `isNew` | The **New** tag: the question came from the signed-in person's latest generation, until they close its badge |
| `canDelete` | `false` greys out the bin: the question is in an assessment, or a student has answered it |

**View (the eye):** `GET /questions/:id` returns one question with the same fields, without `usage`, `isNew` and `canDelete`.

The **Live** badge on the page: show it while the badge request's `status` is `generating`.

### 6.2 Deleting (p17)

**One:** `DELETE /questions/:id` → `{ "id": 131 }`

A question in an assessment, or one a student has answered, is not deleted (`409`):

```json
{
  "statusCode": 409,
  "code": "QUESTION_IN_USE",
  "message": "This question is used in JS Functions & Async — Adaptive Check. Remove it from the assessment before deleting it.",
  "details": {
    "reason": "in_assessment",
    "usedIn": [
      { "id": 2, "title": "JS Functions & Async — Adaptive Check" }
    ]
  }
}
```

**Several ("Delete MCQs (3)"):** `POST /questions/bulk-delete` → `200`, with at most 100 ids.

```json
{ "ids": [131, 125, 132] }
```

It deletes what it can and reports the rest:

```json
{
  "deleted": [131, 130],
  "notDeleted": [
    {
      "id": 125,
      "question": "Async/Await & Promises: generated hard question 1 (request 2)",
      "reason": "in_assessment",
      "usedIn": [
        { "id": 2, "title": "JS Functions & Async — Adaptive Check" }
      ]
    }
  ],
  "notFound": []
}
```

The toast "2 MCQs deleted. 1 wasn't deleted because it's used in an assessment: '…' — used in …" is `deleted.length`, `notDeleted[].question` and `notDeleted[].usedIn[].title`. `reason` is `in_assessment` or `has_student_answers`. `notFound` are ids that are not in the organisation's bank.

### 6.3 Topics (p18, p22)

One list serves the Question Bank, the generation dialog and the wizard. A topic added in any of them shows in all three.

**`GET /topic`**. `createdAt` is for the **New** tag.

```json
[
  {
    "id": 1,
    "orgId": 4,
    "name": "JavaScript Basics",
    "description": "Variables, types and operators",
    "subtopic": [],
    "createdAt": "2026-12-03T10:13:16.169Z",
    "updatedAt": "2026-12-03T10:13:16.169Z"
  },
  {
    "id": 2,
    "orgId": 4,
    "name": "Functions & Closures",
    "description": "Scope, closures and higher-order functions",
    "subtopic": [],
    "createdAt": "2026-12-03T10:13:16.169Z",
    "updatedAt": "2026-12-03T10:13:16.169Z"
  },
  {
    "id": 3,
    "orgId": 4,
    "name": "Async/Await & Promises",
    "description": "Asynchronous JavaScript",
    "subtopic": [],
    "createdAt": "2026-12-03T10:13:16.169Z",
    "updatedAt": "2026-12-03T10:13:16.169Z"
  },
  {
    "id": 4,
    "orgId": 4,
    "name": "Error Handling",
    "description": "try, catch and failing safely",
    "subtopic": [],
    "createdAt": "2026-12-03T10:13:16.169Z",
    "updatedAt": "2026-12-03T10:13:16.169Z"
  }
]
```

**`POST /topic`** → `201`

```json
{ "name": "Async Iterators", "description": "Optional", "subtopic": ["Optional", "list"] }
```

```json
{
  "id": 5,
  "orgId": 4,
  "name": "Async Iterators",
  "description": null,
  "subtopic": [],
  "createdAt": "2026-12-03T10:13:19.195Z",
  "updatedAt": "2026-12-03T10:13:19.195Z"
}
```

A name the organisation already has, in any letter case or spacing (`409`). `details.topicId` is the existing topic, to select it instead:

```json
{
  "statusCode": 409,
  "code": "TOPIC_EXISTS",
  "message": "The topic \"Async Iterators\" already exists.",
  "details": { "topicId": 5, "name": "Async Iterators" }
}
```

Also: `PATCH /topic/:id` (the same refusal when renaming onto an existing name), `POST /topic/:id/subtopics` with `{ "subtopic": "Name" }`, and `DELETE /topic/:id` → `{ "id": 5, "deleted": true }`.

A topic with questions in the bank, or selected by an assessment, is neither deleted nor renamed (`409`). Questions and assessment tables find a topic by its name, so a new name would cut it off from them.

- A rename that only changes letter case or spacing is allowed, and so is renaming a topic nothing uses.
- For a rename the message ends "cannot be renamed"; `details` is the same.

```json
{
  "statusCode": 409,
  "code": "TOPIC_IN_USE",
  "message": "\"Error Handling\" has 20 question(s) in the Question Bank and cannot be deleted.",
  "details": {
    "questions": 20,
    "assessments": [
      { "id": 2, "title": "JS Functions & Async — Adaptive Check" }
    ]
  }
}
```

---

## 7. Student

All paths in this section start with `/adaptive-assessment/student`.

### 7.1 The assessment card (p23, p24, p26, p27)

**`GET /adaptive-assessment/student/modules/:moduleId/assessment`**

When the module has nothing for students yet: `{ "assessmentId": null }`. Show nothing.

Otherwise `state` says which card to show.

| `state` | Card |
|---|---|
| `scheduled` | "Assessment Scheduled. Opens … Ends …". **Start Assessment** disabled |
| `open` | "Assessment Open. Ends … Closes in 3 days 8 hours", the proctoring notice, **Start Assessment** |
| `in_progress` | The student started and has not submitted. Take them back to the attempt (7.2) |
| `completed` | "You submitted on …", the score, "Passed · pass mark 60%", **View answers** |
| `ended` | "It closed on … and you didn't attempt it. Talk to your mentor if you think this is wrong." |

Scheduled:

```json
{
  "assessmentId": 2,
  "title": "JS Functions & Async — Adaptive Check",
  "state": "scheduled",
  "opensAt": "2026-12-06T05:00:00.000Z",
  "endsAt": "2026-12-10T13:00:00.000Z",
  "questions": 20,
  "timeLimitMinutes": 45,
  "passingPercentage": 60,
  "proctoring": { "copyPaste": true, "tabChange": true, "maxViolations": 3 },
  "attempt": null,
  "result": null
}
```

Open:

```json
{
  "assessmentId": 1,
  "title": "JS Fundamentals Checkpoint",
  "state": "open",
  "opensAt": "2026-12-03T10:13:16.815Z",
  "endsAt": "2026-12-07T13:00:00.000Z",
  "questions": 20,
  "timeLimitMinutes": 45,
  "passingPercentage": 60,
  "proctoring": { "copyPaste": true, "tabChange": true, "maxViolations": 3 },
  "attempt": null,
  "result": null
}
```

In progress. `attempt` is filled:

```json
{
  "assessmentId": 1,
  "title": "JS Fundamentals Checkpoint",
  "state": "in_progress",
  "opensAt": "2026-12-03T10:13:16.815Z",
  "endsAt": "2026-12-07T13:00:00.000Z",
  "questions": 20,
  "timeLimitMinutes": 45,
  "passingPercentage": 60,
  "proctoring": { "copyPaste": true, "tabChange": true, "maxViolations": 3 },
  "attempt": {
    "startedAt": "2026-12-03T10:13:16.921Z",
    "deadlineAt": "2026-12-03T10:58:16.921Z",
    "secondsLeft": 2699,
    "violationCount": 1
  },
  "result": null
}
```

Completed. `result` is filled:

```json
{
  "assessmentId": 1,
  "title": "JS Fundamentals Checkpoint",
  "state": "completed",
  "opensAt": "2026-12-03T10:13:16.815Z",
  "endsAt": "2026-12-07T13:00:00.000Z",
  "questions": 20,
  "timeLimitMinutes": 45,
  "passingPercentage": 60,
  "proctoring": { "copyPaste": true, "tabChange": true, "maxViolations": 3 },
  "attempt": null,
  "result": {
    "score": 13,
    "totalQuestions": 20,
    "percentage": 65,
    "passed": true,
    "passingPercentage": 60,
    "submittedAt": "2026-12-03T10:13:17.073Z",
    "submissionType": "manual"
  }
}
```

| On the card | From |
|---|---|
| Tiles: Questions "20 MCQs", Time limit "45 minutes", To pass "60%" | `questions`, `timeLimitMinutes`, `passingPercentage` |
| "Opens 10 Oct, 10:00 AM IST" / "Ends …" / "Closes in …" | `opensAt`, `endsAt`. `endsAt` can be `null`: no end |
| "Switching tabs and copy-paste are tracked. After a maximum of 3 violations …" | `proctoring`. Mention only what is `true` |
| "13 / 20 · 65%", "Passed · pass mark 60%" | `result` |

`403 NOT_ENROLLED` for a user who is not a student of the module's bootcamp.

### 7.2 Start, and resume (p24, p25)

**`POST /adaptive-assessment/student/assessments/:id/start`** → `200`, no body.

The first call starts the clock. Any later call, such as after a reload, returns the same attempt with the answers saved so far.

```json
{
  "assessmentId": 1,
  "title": "JS Fundamentals Checkpoint",
  "endsAt": "2026-12-07T13:00:00.000Z",
  "startedAt": "2026-12-03T10:13:16.921Z",
  "deadlineAt": "2026-12-03T10:58:16.921Z",
  "secondsLeft": 2699,
  "violationCount": 0,
  "maxViolations": 3,
  "proctoring": { "copyPaste": true, "tabChange": true },
  "questions": [
    {
      "questionId": 14,
      "position": 1,
      "question": "JavaScript Basics: sample medium question 2",
      "options": {
        "1": "First option",
        "2": "Second option",
        "3": "Third option",
        "4": "Fourth option"
      },
      "selectedOption": null
    },
    {
      "questionId": 1,
      "position": 2,
      "question": "JavaScript Basics: sample easy question 1",
      "options": {
        "1": "First option",
        "2": "Second option",
        "3": "Third option",
        "4": "Fourth option"
      },
      "selectedOption": null
    },
    // … 18 more
  ]
}
```

- `questions` are in this student's own order. Use `position` for "Question 7 of 20" and the navigator.
- `selectedOption` is the answer already saved, or `null`.
- `options` are keyed "1" to "4". Send the key as a number.
- No correct answer is in this response.
- `proctoring` says what to watch for; report only what is `true`.

| Code | HTTP | Meaning |
|---|---|---|
| `ASSESSMENT_NOT_OPEN` | 409 | It has not opened yet (`details.opensAt`), or a newer assessment has replaced it |
| `ASSESSMENT_ENDED` | 409 | It has closed |
| `ATTEMPT_ALREADY_SUBMITTED` | 409 | Show the completed card |
| `ATTEMPT_TIME_UP` | 409 | The time ran out while they were away. Show the completed card |
| `ASSESSMENT_NOT_FOUND` | 404 | It was deleted, or is still a draft. Reload the card |
| `NOT_ENROLLED` | 403 | |

```json
{
  "statusCode": 409,
  "code": "ASSESSMENT_NOT_OPEN",
  "message": "This assessment has not opened yet.",
  "details": { "opensAt": "2026-12-06 05:00:00+00" }
}
```

### 7.3 "Save & Next" (p25)

**`PUT /adaptive-assessment/student/assessments/:id/answers/:questionId`** → `200`

```json
{ "selectedOption": 2 }
```

Send `{ "selectedOption": null }` to clear an answer.

```json
{ "saved": true, "answered": 1, "secondsLeft": 2699 }
```

`answered` is for the navigator. `secondsLeft` keeps the countdown in step with the server.

| Code | HTTP | Meaning | Do |
|---|---|---|---|
| `ATTEMPT_TIME_UP` | 409 | The time is over | Call submit (7.5), then show the result |
| `ATTEMPT_ALREADY_SUBMITTED` | 409 | | Show the completed card |
| `QUESTION_NOT_IN_SET` | 400 | Not one of this student's questions | |

### 7.4 Proctoring violations (p25)

**`POST /adaptive-assessment/student/assessments/:id/violations`** → `200`

```json
{ "type": "tab_change" }
```

`type` is `tab_change` or `copy_paste`.

```json
{ "count": 1, "limit": 3, "autoSubmitted": false, "counted": true }
```

"Tab switch detected — 1 of 3" is `count` of `limit`.

On the last one the server submits the attempt itself:

```json
{ "count": 3, "limit": 3, "autoSubmitted": true, "counted": true }
```

When `autoSubmitted` is true, stop the attempt and show the completed card. `counted: false` means the violation was not counted: that kind is not tracked for this assessment, or the attempt is already over.

### 7.5 Submit (p25)

**`POST /adaptive-assessment/student/assessments/:id/submit`** → `200`

```json
{ "answers": [ { "questionId": 14, "selectedOption": 1 } ] }
```

`answers` is optional. Everything saved with "Save & Next" is already on the server; anything sent here is laid over it. An empty body submits what was saved.

An entry with no `selectedOption` at all is passed over, and the saved answer for that question stands. To clear an answer, send `"selectedOption": null`.

```json
{
  "score": 13,
  "totalQuestions": 20,
  "percentage": 65,
  "passed": true,
  "passingPercentage": 60,
  "submittedAt": "2026-12-03T10:13:17.073Z",
  "submissionType": "manual"
}
```

- The score is against the student's whole set, whatever was sent.
- Call it too when the countdown reaches zero. A submit that arrives within 30 seconds of the deadline counts as sent; a later one is scored from what was saved in time, with `submissionType: "timer"`.
- Calling it twice is safe: the second call returns the same result.
- If the student closes the tab, the server closes the attempt itself the next time anything reads it.

### 7.6 "View answers" (p26)

**`GET /adaptive-assessment/student/assessments/:id/result`**

Which answers were right is held back while classmates can still take the assessment. One set's answer key is the key for everyone still to sit it. The field `answersVisible` says which of the two the page has:

| `answersVisible` | When | `correctOption` and `isCorrect` |
|---|---|---|
| `false` | The assessment is still open | Both are `null` on every question |
| `true` | The assessment has ended | Filled in |

While it is `false`, show the score and the student's own choices, with a line such as "Correct answers will be shown when the assessment ends" in place of the ticks and crosses. **Do not read `isCorrect: null` as wrong.** An assessment with no end time stays open until an instructor ends it (4.1).

While the assessment is open:

```json
{
  "assessmentId": 1,
  "title": "JS Fundamentals Checkpoint",
  "score": 13,
  "totalQuestions": 20,
  "percentage": 65,
  "passed": true,
  "passingPercentage": 60,
  "submittedAt": "2026-12-03T10:13:17.073Z",
  "submissionType": "manual",
  "answersVisible": false,
  "questions": [
    {
      "questionId": 14,
      "position": 1,
      "question": "JavaScript Basics: sample medium question 2",
      "options": {
        "1": "First option",
        "2": "Second option",
        "3": "Third option",
        "4": "Fourth option"
      },
      "selectedOption": 1,
      "correctOption": null,
      "isCorrect": null
    },
    // … 19 more
  ]
}
```

After it has ended:

```json
{
  "assessmentId": 1,
  "title": "JS Fundamentals Checkpoint",
  "score": 13,
  "totalQuestions": 20,
  "percentage": 65,
  "passed": true,
  "passingPercentage": 60,
  "submittedAt": "2026-12-03T10:13:17.073Z",
  "submissionType": "manual",
  "answersVisible": true,
  "questions": [
    {
      "questionId": 14,
      "position": 1,
      "question": "JavaScript Basics: sample medium question 2",
      "options": {
        "1": "First option",
        "2": "Second option",
        "3": "Third option",
        "4": "Fourth option"
      },
      "selectedOption": 1,
      "correctOption": 1,
      "isCorrect": true
    },
    {
      "questionId": 1,
      "position": 2,
      "question": "JavaScript Basics: sample easy question 1",
      "options": {
        "1": "First option",
        "2": "Second option",
        "3": "Third option",
        "4": "Fourth option"
      },
      "selectedOption": 1,
      "correctOption": 1,
      "isCorrect": true
    },
    // … 18 more
  ]
}
```

Questions are in the order the student saw them. `409 ATTEMPT_NOT_SUBMITTED` before the attempt is submitted.

#### Explaining an answer

**`GET /adaptive-assessment/student/assessments/:id/questions/:questionId/explanation`** → `200`

Why a question's correct option is right, for a question of the student's own set. The design has no control for it; add one per question on "View answers", and call the route when the student opens it rather than for every question at once: each question not explained before costs one AI call.

```json
{
  "questionId": 14,
  "explanation": "Correct option: 1 - First option\n\nBecause …",
  "cached": false
}
```

- **Given right after the student submits**, even while the assessment is still open (decided 16 December 2026). Note the difference from the result: the result's `correctOption` stays `null` until the assessment ends, but an explanation names the correct option at once.
- The first line, "Correct option: …", is always built from the stored answer. Show `explanation` as text, keeping its line breaks.
- An explanation is written once per question and kept for every student. `cached` says whether it was kept already; it changes nothing on screen.
- When the AI is unavailable, the explanation is the first line and "A detailed explanation is not available for this question right now." That is a normal `200`, not an error; asking again later can return the full one.
- The earlier `POST /ai-assessment/questions/explain` is for assessments made the earlier way.

| Code | HTTP | Meaning |
|---|---|---|
| `ATTEMPT_NOT_SUBMITTED` | 409 | The student has not submitted, or never started |
| `QUESTION_NOT_IN_SET` | 400 | The question is not in the student's set |
| `ASSESSMENT_NOT_FOUND` | 404 | Deleted, or made the earlier way |

### 7.7 Module grade (p28)

**`GET /adaptive-assessment/student/modules/:moduleId/grade`**

```json
{
  "moduleId": 896,
  "grade": 73.25,
  "sources": [
    "Closures Quiz",
    "Promises Coding Challenge",
    "Module Assessment",
    "JS Fundamentals Checkpoint"
  ],
  "assessmentRemoved": false
}
```

- "Your grade in this module 78%" is `grade`. `null` when nothing is graded yet.
- "From Closures Quiz, Promises Coding Challenge and an earlier assessment" is `sources`. An assessment the instructor deleted is already named "an earlier assessment".
- `assessmentRemoved: true`: show "An assessment you took in this module was removed by your instructor. Your grade hasn't changed."

---

## 8. Reference

### 8.1 The assessment object

Returned by create, get, details, settings, publish and schedule, and as `assessment` by the blueprint save. A full example is at the end of section 3.8.

| Field | Meaning |
|---|---|
| `id` | "Assessment #" |
| `bootcampId`, `moduleId`, `chapterId` | Where it lives |
| `title`, `objective`, `expectedOutcomes`, `questionsPerSet` | Step 1 |
| `isBaseline` | The first adaptive assessment in its module: one set, no level signal |
| `status` | Stored status. Prefer `displayStatus` |
| `displayStatus` | `draft`, `scheduled`, `published`, `ended` |
| `locked` | `true` once live or ended: nothing can be edited |
| `wizardStep` | 1 to 6: the furthest step reached |
| `topics` | The selected topics: `{ topicId, topicName }` |
| `distribution` | The saved table: `{ topicId, topicName, easy, medium, hard }` per topic |
| `levelSignal` | `{ chapterId, title, type, weightage }` per chapter. Empty for a Baseline, and when no chapter counts |
| `pool.status` | `not_built`, `built`, `stale` |
| `pool.builtAt` | When the sets were built |
| `pool.setCount` | 6, or 1 for a Baseline |
| `pool.common`, `pool.unique`, `pool.mixPerSet` | Per set, worked out from the table |
| `pool.sets` | `{ id, levelCode }` per built set, A+ first. Empty until built |
| `settings` | `passingPercentage`, `timeLimitMinutes`, `proctoring { copyPaste, tabChange, maxViolations }`. `null` until step 5 |
| `schedule` | `startDatetime`, `endDatetime` |
| `visibility` | `current`, `hidden_newer_saved`, `ended`, `draft` |
| `savedBy`, `savedByMe`, `savedAt` | Who published or scheduled it last, and when |
| `questionsAddedSinceSave` | Questions generated for this assessment since its draft was last saved |

### 8.2 Values

| Field | Values |
|---|---|
| `displayStatus` | `draft` · `scheduled` (before the start) · `published` (from start to end) · `ended` |
| `visibility` | `current` · `hidden_newer_saved` · `ended` · `draft` |
| `pool.status` | `not_built` · `built` · `stale` (edited after building; build again) |
| Student `state` | `scheduled` · `open` · `in_progress` · `completed` · `ended` |
| `submissionType` | `manual` · `timer` · `violations` |
| Submission `status` | `not_started` · `in_progress` · `submitted` |
| Generation `status` | `generating` · `completed` · `completed_with_gaps` · `failed` |
| Violation `type` | `tab_change` · `copy_paste` |
| Violation `action` | `warning` · `auto_submitted` |
| Chapter `type` | `quiz` · `coding_problem` · `assessment` |
| Set `levelCode` | `A+` · `A` · `B` · `C` · `D` · `E`, or `null` for a Baseline's one set |

### 8.3 Error codes

| Code | HTTP | Where |
|---|---|---|
| `VALIDATION_FAILED` | 400 | Any body or path value that is wrong. `details.fields` |
| `NOT_SIGNED_IN` | 401 | The token carries no user |
| `STAFF_ONLY` | 403 | A student called a staff route |
| `ORG_CONTEXT_REQUIRED` | 400 | Super admin without `?orgId=` |
| `ORG_NOT_FOUND` | 404 | |
| `ORG_MISMATCH` | 403 | Another organisation's module or assessment |
| `MODULE_NOT_FOUND` | 404 | |
| `MODULE_NOT_ELIGIBLE` | 409 | No longer returned (since 10 December 2026) |
| `CHAPTER_NOT_IN_MODULE` | 400 | Create |
| `ASSESSMENT_NOT_FOUND` | 404 | Missing, deleted, or made the earlier way |
| `ASSESSMENT_LIVE_LOCKED` | 409 | Any edit, or delete, once live |
| `TOPIC_NOT_FOUND`, `TOPIC_REPEATED` | 400 | Propose, check, blueprint |
| `LEVEL_SIGNAL_INVALID` | 400 / 409 | Blueprint (400), build (409) |
| `DISTRIBUTION_MISSING`, `DISTRIBUTION_TOTAL_MISMATCH` | 409 | Build |
| `POOL_SHORT` | 409 | Build. `details.shortages` |
| `POOL_MIX_MISMATCH` | 409 | Build. Should not happen; report it |
| `POOL_NOT_BUILT` | 409 | Sets, publish |
| `SETTINGS_INVALID` | 400 | Settings |
| `SETTINGS_INCOMPLETE` | 409 | Publish. `details.missing` |
| `SCHEDULE_START_REQUIRED`, `SCHEDULE_END_REQUIRED`, `SCHEDULE_END_INVALID`, `SCHEDULE_START_IN_PAST`, `SCHEDULE_END_IN_PAST`, `SCHEDULE_END_BEFORE_START` | 400 | Publish, change schedule |
| `NOT_SCHEDULED` | 409 | Change schedule |
| `NOT_LIVE` | 409 | End now, for an assessment that is not live |
| `CONFIRMATION_REQUIRED` | 400 | Delete |
| `BELOW_ASSESSMENT_MINIMUM` | 400 | Generate. `details.below` |
| `GENERATION_REQUEST_NOT_FOUND` | 404 | Not this person's request |
| `GENERATION_NOT_FINISHED`, `GENERATION_NOT_FAILED`, `GENERATION_NO_GAPS` | 409 | Dismiss, retry, generate remaining |
| `QUESTION_IN_USE` | 409 | Delete a question. `details.usedIn` |
| `TOPIC_EXISTS` | 409 | Add or rename a topic. `details.topicId` |
| `TOPIC_IN_USE` | 409 | Delete or rename a topic. `details.questions`, `details.assessments` |
| `NOT_ENROLLED` | 403 | Student routes |
| `ASSESSMENT_NOT_OPEN`, `ASSESSMENT_ENDED` | 409 | Start |
| `ATTEMPT_NOT_FOUND` | 404 | Save, violation or submit before starting; a submission that does not exist |
| `ATTEMPT_ALREADY_SUBMITTED`, `ATTEMPT_TIME_UP` | 409 | Start, save |
| `ATTEMPT_NOT_SUBMITTED` | 409 | Result, explanation |
| `QUESTION_NOT_IN_SET` | 400 | Save, explanation |

### 8.4 Easy to get wrong

- **A Baseline has one set.** Hide the level signal and the set tabs, and expect `pool.setCount: 1`, `levelCode: null`, `common: 0`.
- **Scheduling a new assessment hides the one before it at once**, even while the older one is still live. Students see only the most recently saved.
- **Editing a scheduled assessment can send it back to draft** (section 4.1).
- **The result hides which answers were right until the assessment has ended.** Check `answersVisible` before drawing ticks and crosses; `isCorrect: null` does not mean wrong (section 7.6).
- **An assessment published with no end time never ends by itself.** Until someone ends it (section 4.1) it cannot be edited or deleted, and its students never see the right answers.
- **A topic in use cannot be renamed**, only one that has no questions and is in no assessment (section 6.3).
- **An explanation names the correct option right after submitting**, while the result still holds the answer key back until the end (section 7.6).
- **A six-set assessment with no level signal** gives every student Set C (section 3.4).
- **`current` is wrapped:** `{ "request": null }`, not a bare `null`.
- **DELETE of an assessment needs a JSON body.**
- **Numbers are numbers.** `"20"` is refused where `20` is expected.
- **Times need their zone when sent**, and come back in UTC.
- **Ids in a path** must be positive whole numbers.
- **Assessments made the earlier way** are not in the new list. Their results still count in module grades.

---

## 9. A first end-to-end pass

Run this once on dev, in order. Each step is one screen of the design.

1. Open any module. `eligibility` says `eligible: true`, `wouldBeBaseline: true`.
2. Create the assessment. It comes back with `isBaseline: true`.
3. Pick topics, save the blueprint with no level signal, build. `build-pool` returns one set.
4. Review the set, save settings, **Publish Now**.
5. As a student of that bootcamp: the card is `open`. Start, save two answers, switch tabs once, submit. The card is `completed`.
6. As staff: the submissions list shows the attempt; module grades show the student.
7. Create a second assessment in the same module. It is not the Baseline. Pick a topic with too few questions: the check reports a shortage.
8. **Generate missing questions**. Watch the badge go from `generating` to `completed`, then **Go back to Assessment Generation**: `canBuild` is true.
9. Build: six sets. Schedule it. In the list it is `current` and the first one is `hidden_newer_saved`.
10. Delete a draft with `{ "confirm": true }`.
11. As the student of step 5, open `result`: `answersVisible` is `false` and no question says which option was right. As staff, end the first assessment with `POST …/end`. The student's `result` now has `answersVisible: true`, and the assessment can be deleted.
12. As the same student, right after submitting, open the explanation of a question of her set. A second open returns `cached: true`.
