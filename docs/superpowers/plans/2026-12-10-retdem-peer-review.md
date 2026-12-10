# Return Demonstration Peer Review Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let students rate a groupmate's Return Demonstration on the same skill checklist and read what their groupmates said about theirs. This is for students only: instructors don't see it, and it never counts toward a grade.

**Architecture:** Migration 101 adds one table, `return_demo_peer_reviews`. Each row is one student's review of one groupmate's assignment. It is kept apart from the grading tables (`scenario_task_completions`, `scenario_task_step_ratings`), so nothing that scores, finalizes, reports or feeds ML can read it. Three student-only API routes serve it, and the mobile app gets a peer section on `retdem/[id]` and a rating screen. The student web app at `/student` is the same Expo app, so it gets the feature when the bundle is republished.

**Tech Stack:** Next.js App Router (`web/`), Supabase/PostgREST using the service role, Expo Router (`mobile/`, shipped over the air), and tsx check scripts. The repo has no test runner.

**Spec:** None yet. The design decisions are in the next section and need your approval before Task 1.

## Status check (2026-12-10)

I searched the repo for peer review or peer assessment. **It does not exist.** There is no `peer` table, route, screen or copy. The only matches are Tailwind `peer` CSS classes and the demo text "Encourage peer coaching". Today only the instructor rates a Return Demonstration, through `scenario_task_step_ratings`. The student sees those ratings on `mobile/app/retdem/[id].tsx` and does nothing else with the checklist.

## Design decisions (my defaults, please confirm or change)

1. **Who reviews whom:** a student can review a classmate only when **both are in the same group (`team_members`) and both are assigned the same Return Demonstration (`scenario_id`)**. Students who aren't in a group see "Peer review opens once your instructor puts you in a group".
2. **When:** reviews can be written at any time, including practice before the demonstration day, until the reviewee's assignment is graded (`status = 'completed'`). After that, no new reviews or edits. A review stays a **draft** until the reviewer submits it. Once submitted it is **locked**.
3. **What a review holds:** a rating per checklist step on the same scale (Excellent / Satisfactory / Needs Practice / N/A), an optional note per skill (500 characters at most), and an optional overall comment (1000 characters at most). Skipping a step is allowed. A review needs at least one rated step to be submitted.
4. **Student side only:** there are no faculty or dean pages, routes or exports. Reviews are not counted in the score, course grading, skill mastery (BKT), ML features, reports or attendance.
5. **Names are shown, not anonymous.** The reviewee sees who wrote each review. No instructor moderates these reviews, so a name attached to each comment is what keeps them civil. *(Alternative: show "Classmate 1, 2…". Tell me if you prefer that.)*
6. **Notification:** the reviewee gets one in-app notification when a groupmate submits a review: "<Name> reviewed your <title>". It goes through `insertNotifications()` in `web/app/lib/notify.ts`.
7. **The reviewee sees:** each submitted review in full, plus a per-step tally, for example "Step 4: 2 Excellent · 1 Needs Practice". Drafts are never shown to the reviewee.

## Global Constraints

- New migration number: **101** (`101_return_demo_peer_reviews.sql`). The highest today is 100.
- Rating values stored are `'excellent' | 'satisfactory' | 'needs_practice' | 'not_applicable'`, the same as `ChecklistRating` in `mobile/lib/task-ratings.ts`. The table enforces them with a check constraint.
- Limits: skill note ≤ 500 characters, comment ≤ 1000 characters. Both are trimmed, and an empty string is stored as null.
- Only Return Demonstrations get peer review (`kind = 'return_demo'` through `scenarioKinds`/`kindOf` in `web/app/lib/scenario-kind.ts`). Patient Cases are refused with 404.
- Every route checks `session.role === 'student'` (403 otherwise) and writes through `getSupabaseAdmin()`. RLS lets a student read only the rows they wrote and the submitted rows about them. There are no faculty policies.
- Before 101 is applied, the routes answer 503 `Peer review needs database migration 101 applied first.` (Postgres error `42P01`). The app hides the peer section when it gets a 503.
- Read `web/node_modules/next/dist/docs/` on route handlers before writing a route, as `web/AGENTS.md` says. Copy the `params: Promise<{ id: string }>` pattern from `web/app/api/student/scenarios/[id]/tasks/route.ts`.
- Mobile: no new dependencies, and no edits to `app.json`, `eas.json` or `package.json`. Ship with `npm run publish-update`, then `node scripts/publish-web.mjs` for `/student`.
- Copy: the section title is "Peer review". The reviewer's button is "Review <first name>". The reviewee's heading is "Feedback from your group". The footnote is "Peer reviews don't count toward your grade, and your instructor doesn't see them."
- Commits: run `./check.sh web` (and `mobile` for mobile tasks) before committing, and commit only on "All blocking checks passed". Name the paths explicitly and never use `git add -A`. Don't push unless you ask.

## Review Focus

1. **A student reviewing someone they shouldn't:** themselves, a student in another group, or a groupmate assigned a different Return Demonstration. All of these get 403. Pinned in Task 2 (`canPeerReview`).
2. **Ratings for steps that aren't on this checklist,** such as a forged `step_id`, or a step from another skill after the instructor removed that skill. These are dropped silently, never stored. Pinned in Task 2 (`cleanPeerReview`).
3. **Editing after submit, or after the reviewee was graded.** Both get 409 and nothing changes. Pinned in Task 3 (route) through `canPeerReview`'s `locked` reason.
4. **A draft reaching the reviewee.** The feedback route returns only rows with `submitted_at` set. Pinned in Task 2 (`summarizePeerFeedback` ignores drafts).
5. **A student who leaves the group after writing a review.** The review stays visible to the reviewee, because it is history. The ex-groupmate can no longer edit it (403). Pinned in Task 2.

---

### Task 1: Migration 101

**Files:**
- Create: `web/supabase/migrations/101_return_demo_peer_reviews.sql`

- [ ] **Step 1: Write the migration.** Use the header comment style of 094. The table:

```sql
create table if not exists public.return_demo_peer_reviews (
  id uuid primary key default gen_random_uuid(),
  -- The reviewee's assignment.
  assignment_id uuid not null references public.scenario_assignments(id) on delete cascade,
  reviewer_id uuid not null references public.users(id) on delete cascade,
  -- { "<scenario_task_steps.id>": "excellent" | "satisfactory" | "needs_practice" | "not_applicable" }
  ratings jsonb not null default '{}'::jsonb,
  -- { "<scenario_tasks.id>": "note" }
  skill_notes jsonb not null default '{}'::jsonb,
  comment text check (comment is null or char_length(comment) <= 1000),
  submitted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (assignment_id, reviewer_id)
);
```

Then add these, all re-runnable:
- An index on `reviewer_id`.
- RLS enabled.
- Policy "reviewer reads own peer reviews": `reviewer_id = auth.uid()`.
- Policy "student reads submitted peer reviews of own assignment": `submitted_at is not null` and the assignment's `student_id = auth.uid()`.
- The `set_updated_at` trigger.

Ratings are checked in the API, not the table, because a jsonb value check would need a function. The header comment says why.

- [ ] **Step 2: Apply it twice on a throwaway Postgres.** Use the same recipe as Task 1 Step 2 of `2026-10-15-return-demonstrations.md`, with stub `users`, `scenario_assignments` and `set_updated_at`. Expected: both runs succeed, and a second insert with the same `(assignment_id, reviewer_id)` fails on the unique constraint.

- [ ] **Step 3: `./check.sh security`**, which also checks that no two migrations share a number, then commit.

### Task 2: Peer-review rules (pure functions) and checks

**Files:**
- Create: `web/app/lib/peer-review.ts`
- Create: `web/scripts/check-peer-reviews.ts`
- Modify: `web/package.json`: add `"check:peer-reviews": "tsx scripts/check-peer-reviews.ts"`

**Interfaces (produced):**
- `type PeerRating = 'excellent' | 'satisfactory' | 'needs_practice' | 'not_applicable'`
- `PEER_REVIEW_NEEDS_MIGRATION` (the exact 503 string)
- `isMissingPeerTable(error: { code?: string } | null): boolean` is true for `42P01` and `PGRST205`.
- `canPeerReview(i: { reviewerId: string; reviewerTeamId: string | null; reviewerScenarioIds: ReadonlySet<string>; reviewee: { studentId: string; scenarioId: string; status: string; teamId: string | null }; existing: { submitted_at: string | null } | null }): { ok: true } | { ok: false; reason: 'self' | 'no_team' | 'other_team' | 'not_assigned' | 'locked' }`. The order of checks is self, then team, then assignment, then lock. `locked` covers both a submitted review and a reviewee whose status is `completed`. `reason` maps to 403, except `locked`, which maps to 409.
- `cleanPeerReview(body: unknown, steps: ReadonlyArray<{ id: string; task_id: string }>): { ratings: Record<string, PeerRating>; skill_notes: Record<string, string>; comment: string | null; submit: boolean }` keeps only known step and task ids and valid rating values, trims text, and turns empty text into null.
- `summarizePeerFeedback(reviews: ReadonlyArray<{ ratings: Record<string, PeerRating>; submitted_at: string | null }>): Map<string, Record<PeerRating, number>>` counts per step and skips drafts.

- [ ] **Step 1: Write the failing checks** with the `check`/`eq` helpers copied from `scripts/check-return-demos.ts`. The checks:
  - `canPeerReview` gives `self` when reviewer = reviewee.
  - It gives `no_team` when `reviewerTeamId` is null.
  - It gives `other_team` when the team ids differ, which covers a student who left the group.
  - It gives `not_assigned` when `reviewerScenarioIds` lacks the reviewee's scenario.
  - It gives `locked` when `existing.submitted_at` is set or reviewee status is `completed`.
  - Otherwise it gives `{ ok: true }`.
  - `cleanPeerReview` drops an unknown step id, drops a rating of `'very_good'`, keeps `'not_applicable'`, cuts a 501-character note to 500 characters (it stores `slice(0, 500)` and doesn't reject), and turns `'   '` into a null comment.
  - `summarizePeerFeedback` on two submitted reviews and one draft counts only the two.
  - `isMissingPeerTable({ code: '42P01' })` is true.
- [ ] **Step 2:** `cd web && npm run check:peer-reviews` should fail because the module is missing.
- [ ] **Step 3: Implement `peer-review.ts`.** Import only types, so it is safe to use from the client.
- [ ] **Step 4:** `npm run check:peer-reviews` should pass.
- [ ] **Step 5:** `./check.sh web`, then commit.

### Task 3: Student API routes

**Files:**
- Create: `web/app/api/student/scenarios/[id]/peers/route.ts`. `GET` (where `id` is **my** assignment) lists my groupmates who have the same Return Demonstration.
- Create: `web/app/api/student/peer-reviews/[assignmentId]/route.ts`. `GET` and `PUT` work on the **groupmate's** assignment: the checklist plus my review.
- Create: `web/app/api/student/scenarios/[id]/peer-feedback/route.ts`. `GET` returns the submitted reviews of **my** assignment.

**Interfaces (produced, JSON):**
- `GET …/peers` returns `{ peers: Array<{ assignment_id: string; student_id: string; name: string; my_review: 'none' | 'draft' | 'submitted'; locked: boolean }>, team_name: string | null }`. If I have no team: `{ peers: [], team_name: null }`.
- `GET /peer-reviews/:assignmentId` returns `{ reviewee: { name: string; scenario_title: string }, tasks: Array<{ id; title; description; steps: Array<{ id; title }> }>, review: { ratings; skill_notes; comment; submitted_at } | null, locked: boolean }`. It **never includes the instructor's ratings, remarks or score.** Build `tasks` from `scenario_tasks` and `fetchTaskSteps` (in `lib/scenario-tasks.ts`) only.
- `PUT /peer-reviews/:assignmentId` takes body `{ ratings, skill_notes, comment, submit: boolean }` and returns `{ review }`. Upsert on `(assignment_id, reviewer_id)`. With `submit`, the review needs at least one rating (400 `Rate at least one step before submitting.`), and on success it sets `submitted_at` and sends the notification from Decision 6 with `link` set to `/retdem/<assignmentId>`.
- `GET …/peer-feedback` returns `{ reviews: Array<{ reviewer_name; ratings; skill_notes; comment; submitted_at }>, tally: Record<stepId, Record<PeerRating, number>> }`.

- [ ] **Step 1:** For each route, write the guard sequence in this order:
  1. Session and role.
  2. Load the assignment(s).
  3. Check the kind is `return_demo` (404 otherwise).
  4. Load both students' `team_members.team_id` and the reviewer's assignment scenario ids.
  5. Call `canPeerReview`.
  6. On a missing table, answer 503.
- [ ] **Step 2: Do a manual smoke test with the seeded review accounts** (`web/scripts/seed-review-accounts.ts` has a student and four classmates in one section). Put two of them in a group, assign both one Return Demonstration, and check each of these:
  - `peers` lists the other student.
  - `PUT` a draft, then the reviewee's `peer-feedback` is empty.
  - Submit, then it appears and one notification row exists.
  - A second `PUT` gets 409.
  - A third student outside the group gets 403.
- [ ] **Step 3:** `./check.sh web`, then commit.

No demo-mode handlers are needed. `lib/demo` mocks only the routes the **web portal** calls, and these routes are called only by the student app.

### Task 4: Mobile API client and the reviewee's view

**Files:**
- Modify: `mobile/lib/api.ts`. Add the types and `fetchPeers(assignmentId)`, `fetchPeerReview(peerAssignmentId)`, `savePeerReview(peerAssignmentId, body)` and `fetchPeerFeedback(assignmentId)`. Use `cachedGet` for reads and `api(...)` for the save, which is not queued offline, the same as `saveReturnDemoForm`.
- Create: `mobile/components/PeerReviewSection.tsx`. It takes `{ assignmentId: string }`.
- Modify: `mobile/app/retdem/[id].tsx`. Render `<PeerReviewSection>` after the "Skills to demonstrate" card.

- [ ] **Step 1: Build `PeerReviewSection`.** It has two parts:
  - **Review a groupmate:** one row per peer, showing name, status badge (Not started / Draft / Submitted) and a "Review <first name>" button that opens `/retdem/peer/<assignment_id>`. Rows marked `locked` show "Closed".
  - **Feedback from your group:** each review in a collapsible card with the reviewer name, date, comment and skill notes. Under each step of the student's own checklist, the tally chips use `TASK_RATING_BADGE`.
  - The footnote copy goes at the bottom.
  - On a 503 or an empty team, render the "opens once you're in a group" message, or nothing at all on a 503.
- [ ] **Step 2:** `cd mobile && npx tsc --noEmit` should pass, then commit after `./check.sh mobile`.

### Task 5: Mobile rating screen

**Files:**
- Create: `mobile/app/retdem/peer/[id].tsx`, where `id` is the groupmate's assignment.

- [ ] **Step 1: Build the screen.**
  - Header: "Reviewing <name>" and the Return Demonstration title.
  - Per skill: a card in the style of the checklist modal in `retdem/[id].tsx`. Each step row has four chips: Excellent / Satisfactory / Needs Practice / N/A. Tapping the selected chip again clears it.
  - Each skill has a note field (maxLength 500).
  - At the bottom: an overall comment field (maxLength 1000), then **Save draft** and **Submit**.
  - Submit asks for confirmation with "Submit your review? You can't change it afterwards."
  - When `locked`, everything is read-only.
  - Reuse `splitSkillTitle`: move it from `retdem/[id].tsx` into `mobile/lib/return-demos.ts` and import it in both screens.
- [ ] **Step 2: Check in the browser.** Run `npx expo start --web` against a local web server, sign in as two grouped seed students, and walk through draft, submit, the feedback showing on the other account, and both locked states. Take screenshots.
- [ ] **Step 3:** `./check.sh mobile`, then commit.

### Task 6: Rollout

- [ ] Deploy web. The routes answer 503, and the app hides the section until 101 is applied.
- [ ] Apply `101_return_demo_peer_reviews.sql` in the Supabase SQL editor. To confirm it is live, check that `return_demo_peer_reviews` appears in the REST OpenAPI schema.
- [ ] `cd mobile && npm run publish-update`, then `node scripts/publish-web.mjs` and commit `web/public/student`.
- [ ] Update `docs/manual/student.md` with a short "Peer review" section. Use the footnote copy, and make clear it doesn't affect grades.

## Out of scope

- Any instructor or dean view, export or moderation of peer reviews. If moderation is wanted later, it is a separate change.
- Counting peer ratings in any score, BKT or ML.
- Peer review of Patient Cases or Case Presentations.
- Assigning reviewers automatically or requiring a minimum number of reviews.
