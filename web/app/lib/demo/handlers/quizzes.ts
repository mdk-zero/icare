"use client";

import { json, notFound, route, sleep, type DemoContext } from "../router";
import { newId } from "../store";
import type { DemoQuiz } from "../fixtures/school";
import { SKILL_QUESTIONS } from "@/scripts/data/skill-questions";
import { audit } from "./shared";
import { courseDb, linkActivityCourses } from "./courses";
import { listSkillSummaries } from "../fixtures/skills";
import { parseDeadline } from "@/app/lib/deadline-input";
import { quizGrade } from "@/app/lib/quiz-attempts";
import { criteriaWeights, PROVISIONAL_CRITERION_WEIGHT } from "@/app/lib/criteria-weights";
import { byName, manageableSections, sectionName, teamLabel, visibleSections, visibleStudents } from "./scope";

/** Quizzes (skill assessments): the builder, publishing, assigning and results. */

type Ctx = DemoContext;

const staffOnly = (ctx: Ctx) => ctx.role === "faculty" || ctx.role === "admin";
const forbidden = () => json({ error: "Forbidden" }, 403);

function scopedIds(ctx: Ctx) {
  return new Set(visibleStudents(ctx.db, ctx.role, ctx.viewer.id).map((s) => s.id));
}

function canEdit(ctx: Ctx, quiz: DemoQuiz) {
  if (quiz.created_by === ctx.viewer.id) return true;
  if (ctx.role === "admin") {
    const owner = ctx.db.users.find((u) => u.id === quiz.created_by);
    return !owner || owner.admin_id === ctx.viewer.id;
  }
  return false;
}

const NOT_YOURS = () => json({ error: "Only the instructor who created this assessment can change it." }, 403);

// --- Essays (097) -------------------------------------------------------------
// Demo tries were taken before any essay was asked, so a quiz given an essay
// shows each submitted try with a written answer to grade. Grades live for the
// visit, like everything else in the demo.

const DEMO_ESSAY_ANSWERS = [
  "I would first check the patient's identity with two identifiers and explain the procedure. Then I would perform hand hygiene, gather the equipment, and assess the site before starting. I would monitor the patient's response and document the findings and any teaching given.",
  "Safety comes first: identify the patient, explain what will happen, and keep their privacy. I would compare the result with the baseline and report anything abnormal to the nurse in charge.",
  "Check the order, wash hands, and identify the patient. Do the procedure carefully and write it in the chart.",
];

const essayGrades = new Map<string, { points: number; feedback: string | null; graded_at: string }>();

// Claude grades an essay when the student hands it in, so a demo essay arrives
// already graded; the instructor's own grade replaces it.
const DEMO_AI_SHARES = [0.85, 0.7, 0.4];
const DEMO_AI_FEEDBACK = [
  "You covered patient identification, hand hygiene and documentation well. Add how you would assess the patient's response during the procedure.",
  "Your answer puts safety first, which is right. It needs the steps in order and what you would document.",
  "You named the right steps but gave no detail on why each matters. Explain your reasoning and what you would watch for.",
];
const essayKey = (attemptId: string, questionId: string) => `${attemptId}:${questionId}`;

function essaysOf(ctx: Ctx, quizId: string) {
  return questionsOf(ctx, quizId).filter((q) => q.question_type === "essay");
}

/** About one try in six is one the AI could not grade (the student kept AI off, or it was down): it waits for the instructor. */
const aiCouldNotGrade = (attemptId: string) => [...attemptId].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % 6 === 0;

function essayAttempt(
  ctx: Ctx,
  quizId: string,
  attempt: { id: string; score: number | null; total_questions?: number },
  index: number,
) {
  const essays = essaysOf(ctx, quizId);
  const rows = essays.map((q, i) => {
    const given = essayGrades.get(essayKey(attempt.id, q.id)) ?? null;
    const max = q.points || 10;
    const k = (index + i) % DEMO_AI_SHARES.length;
    const grade =
      given ??
      (aiCouldNotGrade(attempt.id)
        ? { points: null, feedback: null, graded_at: null }
        : { points: Math.round(max * DEMO_AI_SHARES[k]), feedback: DEMO_AI_FEEDBACK[k], graded_at: new Date().toISOString() });
    return {
      question_id: q.id,
      question: q.content,
      guidance: q.explanation || null,
      position: q.position,
      answer_text: DEMO_ESSAY_ANSWERS[(index + i) % DEMO_ESSAY_ANSWERS.length],
      max_points: max,
      points_awarded: grade.points,
      feedback: grade.feedback,
      graded_at: grade.graded_at,
      ai_graded: given === null && grade.points !== null,
    };
  });
  const awaiting = rows.some((r) => r.points_awarded === null);
  const max = rows.reduce((sum, r) => sum + r.max_points, 0);
  const earned = rows.reduce((sum, r) => sum + (r.points_awarded ?? 0), 0);
  // The try's own score stands for its checked questions; the essays add to it.
  // A try serves a fixed number of questions (the essay is one of them), not the whole pool.
  const checked = Math.max(0, (attempt.total_questions ?? questionsOf(ctx, quizId).length) - essays.length);
  const base = ((attempt.score ?? 0) / 100) * checked;
  const score = checked + max > 0 ? Math.round(((base + earned) / (checked + max)) * 10000) / 100 : 0;
  return { rows, awaiting, score };
}

function questionsOf(ctx: Ctx, quizId: string) {
  return ctx.db.questions.filter((q) => q.assessment_id === quizId).sort((a, b) => a.position - b.position);
}

/** What migration 089's trigger does: each criterion's weight is its share of the questions. */
function reweigh(ctx: Ctx, quizId: string) {
  const criteria = ctx.db.criteria.filter((c) => c.assessment_id === quizId).sort((a, b) => a.sort_order - b.sort_order);
  const weights = criteriaWeights(criteria.map((c) => ctx.db.questions.filter((q) => q.criteria_id === c.id).length));
  criteria.forEach((c, i) => {
    c.weight = weights[i];
  });
}

/** lib/assessment-validation.ts assessmentPublishBlockers, over the demo tables. */
function publishBlockers(ctx: Ctx, quiz: DemoQuiz, totalOverride?: number | null) {
  const criteria = ctx.db.criteria.filter((c) => c.assessment_id === quiz.id);
  const questions = questionsOf(ctx, quiz.id);
  const blockers: { code: string; message: string }[] = [];
  if (questions.length === 0) return [{ code: "no_questions", message: "Cannot publish an assessment with no questions" }];
  if (criteria.length === 0) {
    return [{ code: "no_criteria", message: "Add at least one criterion before publishing — questions are organised by criterion." }];
  }
  const weight = Math.round(criteria.reduce((sum, c) => sum + Number(c.weight), 0) * 100) / 100;
  if (weight !== 100) blockers.push({ code: "weights", message: `Criteria weights must total 100% (currently ${weight}%).` });
  const unassigned = questions.filter((q) => !q.criteria_id);
  if (unassigned.length > 0) {
    blockers.push({
      code: "unassigned_questions",
      message: `${unassigned.length} question${unassigned.length === 1 ? " is" : "s are"} not assigned to a criterion. Unassigned questions are never served.`,
    });
  }
  const poolOf = (id: string) => questions.filter((q) => q.criteria_id === id).length;
  for (const c of criteria) {
    if (poolOf(c.id) < c.min_questions) {
      blockers.push({
        code: "criterion_below_min",
        message: `"${c.name}" needs at least ${c.min_questions} question${c.min_questions === 1 ? "" : "s"} but has ${poolOf(c.id)}.`,
      });
    }
  }
  const total = totalOverride !== undefined ? totalOverride : quiz.total_questions;
  if (total != null) {
    const servable = questions.length - unassigned.length;
    if (total > servable) {
      blockers.push({
        code: "total_exceeds_bank",
        message: `Each attempt is set to serve ${total} questions but only ${servable} ${servable === 1 ? "is" : "are"} assigned to a criterion.`,
      });
    }
    const minimum = criteria.reduce((sum, c) => sum + Math.min(c.min_questions, poolOf(c.id)), 0);
    if (minimum > total) {
      blockers.push({
        code: "minimums_exceed_total",
        message: `Criteria minimums add up to ${minimum} questions, more than the ${total} each attempt serves.`,
      });
    }
  }
  return blockers;
}

/** Who has a quiz, by group, as lib/assigned-groups.ts reports it. */
function assignedGroupsOf(ctx: Ctx, quizId: string, ids: Set<string>) {
  const groups = new Map<string, { key: string; label: string; count: number; student_ids: string[]; deadline: string | null | "mixed" }>();
  for (const a of ctx.db.quizAssignments) {
    if (a.assessment_id !== quizId || !ids.has(a.student_id)) continue;
    const u = ctx.db.users.find((x) => x.id === a.student_id);
    const team = ctx.db.teams.find((t) => t.id === u?.team_id);
    const key = team ? `team:${team.id}` : `section:${u?.section_id ?? "none"}`;
    const label = team ? (teamLabel(ctx.db, team.id) ?? team.name) : (sectionName(ctx.db, u?.section_id) ?? "No section");
    const g = groups.get(key);
    if (g) {
      g.count += 1;
      g.student_ids.push(a.student_id);
      if (g.deadline !== a.deadline) g.deadline = "mixed";
    } else groups.set(key, { key, label, count: 1, student_ids: [a.student_id], deadline: a.deadline });
  }
  return [...groups.values()].sort((x, y) => x.label.localeCompare(y.label, undefined, { numeric: true }));
}

route("GET", "/api/faculty/assessments", (ctx) => {
  if (!staffOnly(ctx)) return forbidden();
  const ids = scopedIds(ctx);
  // Each quiz's course (070), for grouping the list by course.
  linkActivityCourses(ctx.db);
  return {
    assessments: ctx.db.quizzes
      .slice()
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((q) => ({
        ...q,
        question_count: ctx.db.questions.filter((x) => x.assessment_id === q.id).length,
        student_count: ctx.db.quizAssignments.filter((a) => a.assessment_id === q.id && ids.has(a.student_id)).length,
        assigned_groups: assignedGroupsOf(ctx, q.id, ids),
      })),
  };
});

route("POST", "/api/faculty/assessments", (ctx) => {
  if (!staffOnly(ctx)) return forbidden();
  const { db, body, viewer } = ctx;
  const title = typeof body?.title === "string" ? body.title.trim() : "";
  if (!title) return json({ error: "Title is required" }, 400);
  const limit = body?.time_limit_seconds == null ? null : Number(body.time_limit_seconds);
  if (limit !== null && (!Number.isInteger(limit) || limit <= 0)) return json({ error: "Invalid time limit" }, 400);
  const attempts = body?.max_attempts == null || body.max_attempts === "" ? 2 : Number(body.max_attempts);
  if (!Number.isInteger(attempts) || attempts < 1) return json({ error: "Attempts allowed must be a whole number, at least 1" }, 400);
  const now = new Date().toISOString();
  const quiz: DemoQuiz = {
    id: newId(),
    created_by: viewer.id,
    title,
    description: typeof body?.description === "string" ? body.description.trim() : "",
    category: typeof body?.category === "string" && body.category ? body.category : "General",
    time_limit_seconds: limit,
    is_published: false,
    is_ai_generated: false,
    // Chosen sections, else the course's sections, as the server does.
    target_sections:
      Array.isArray(body?.target_sections) && body.target_sections.length > 0
        ? body.target_sections
        : (() => {
            const offering = courseDb(db).offerings.find((o) => o.id === body?.offering_id);
            return offering ? offering.section_ids.map((id) => sectionName(db, id)).filter((n): n is string => Boolean(n)) : [];
          })(),
    total_questions: null,
    max_attempts: attempts,
    created_at: now,
    updated_at: now,
    scenario_id: null,
    offering_id: typeof body?.offering_id === "string" && body.offering_id ? body.offering_id : null,
  };
  db.quizzes.push(quiz);
  audit(db, viewer, "assessment.create", "assessments", { message: `Created quiz “${title}”` }, quiz.id);
  return json({ assessment: quiz }, 201);
});

route("GET", "/api/faculty/assessments/:id", (ctx) => {
  if (!staffOnly(ctx)) return forbidden();
  const quiz = ctx.db.quizzes.find((q) => q.id === ctx.params.id);
  if (!quiz) return notFound("Assessment not found");
  return {
    assessment: {
      ...quiz,
      questions: questionsOf(ctx, quiz.id),
      assigned_count: ctx.db.quizAssignments.filter((a) => a.assessment_id === quiz.id).length,
    },
    blockers: publishBlockers(ctx, quiz),
  };
});

route("PATCH", "/api/faculty/assessments/:id", (ctx) => {
  if (!staffOnly(ctx)) return forbidden();
  const { db, body, viewer } = ctx;
  const quiz = db.quizzes.find((q) => q.id === ctx.params.id);
  if (!quiz) return notFound("Assessment not found");
  if (!canEdit(ctx, quiz)) return NOT_YOURS();
  const updates: Partial<DemoQuiz> = {};
  if (body?.title !== undefined) {
    if (typeof body.title !== "string" || !body.title.trim()) return json({ error: "Invalid title" }, 400);
    updates.title = body.title.trim();
  }
  if (body?.description !== undefined) updates.description = typeof body.description === "string" ? body.description.trim() : "";
  if (body?.category !== undefined) updates.category = body.category;
  if (body?.time_limit_seconds !== undefined) {
    const t = body.time_limit_seconds === null ? null : Number(body.time_limit_seconds);
    if (t !== null && (!Number.isInteger(t) || t <= 0)) return json({ error: "Invalid time limit" }, 400);
    updates.time_limit_seconds = t;
  }
  if (body?.is_published !== undefined) {
    if (typeof body.is_published !== "boolean") return json({ error: "Invalid is_published" }, 400);
    updates.is_published = body.is_published;
  }
  if (body?.offering_id !== undefined) {
    const offeringId = typeof body.offering_id === "string" ? body.offering_id : "";
    const own = courseDb(db).offerings.find((o) => o.id === offeringId && o.faculty_id === viewer.id);
    if (viewer.role === "faculty" && !own) return json({ error: "You can only make this for a course you teach." }, 400);
    updates.offering_id = offeringId || null;
  }
  if (body?.target_sections !== undefined) {
    if (!Array.isArray(body.target_sections)) return json({ error: "Invalid target_sections" }, 400);
    updates.target_sections = [...new Set((body.target_sections as string[]).map((s) => s.trim()).filter(Boolean))];
  }
  if (body?.total_questions !== undefined) {
    const n = body.total_questions === null ? null : Number(body.total_questions);
    if (n !== null && (!Number.isInteger(n) || n <= 0)) return json({ error: "Questions per attempt must be a positive whole number" }, 400);
    updates.total_questions = n;
  }
  if (body?.max_attempts !== undefined) {
    const n = Number(body.max_attempts);
    if (!Number.isInteger(n) || n < 1) return json({ error: "Attempts allowed must be a whole number, at least 1" }, 400);
    updates.max_attempts = n;
  }
  if (Object.keys(updates).length === 0) return json({ error: "No valid fields to update" }, 400);
  if (updates.is_published === true) {
    const blockers = publishBlockers(ctx, quiz, "total_questions" in updates ? updates.total_questions : undefined);
    if (blockers.length > 0) return json({ error: blockers[0].message, blockers }, 400);
  }
  Object.assign(quiz, updates, { updated_at: new Date().toISOString() });
  audit(
    db,
    viewer,
    updates.is_published === true ? "assessment.publish" : updates.is_published === false ? "assessment.unpublish" : "assessment.update",
    "assessments",
    { message: `${updates.is_published === true ? "Published" : updates.is_published === false ? "Unpublished" : "Edited"} quiz “${quiz.title}”` },
    quiz.id,
  );
  return { assessment: quiz };
});

route("DELETE", "/api/faculty/assessments/:id", (ctx) => {
  if (!staffOnly(ctx)) return forbidden();
  const { db, viewer } = ctx;
  const quiz = db.quizzes.find((q) => q.id === ctx.params.id);
  if (!quiz) return notFound("Assessment not found");
  if (!canEdit(ctx, quiz)) return NOT_YOURS();
  db.quizzes = db.quizzes.filter((q) => q.id !== quiz.id);
  db.questions = db.questions.filter((q) => q.assessment_id !== quiz.id);
  db.criteria = db.criteria.filter((c) => c.assessment_id !== quiz.id);
  db.quizAssignments = db.quizAssignments.filter((a) => a.assessment_id !== quiz.id);
  db.attempts = db.attempts.filter((a) => a.assessment_id !== quiz.id);
  audit(db, viewer, "assessment.delete", "assessments", { message: `Deleted quiz “${quiz.title}”` }, quiz.id);
  return { ok: true };
});

// --- Criteria ------------------------------------------------------------------

// The chapters a quiz's criteria can be, as /api/faculty/assessments/:id/chapters:
// those on its course's skill list, or every chapter for a quiz with no course.
route("GET", "/api/faculty/assessments/:id/chapters", async (ctx) => {
  const quiz = ctx.db.quizzes.find((q) => q.id === ctx.params.id);
  if (!quiz) return notFound("Assessment not found");
  const catalog = await listSkillSummaries();
  const db = courseDb(ctx.db);
  const offering = quiz.offering_id ? db.offerings.find((o) => o.id === quiz.offering_id) : undefined;
  const courseSkills = offering ? db.courseSkills.filter((s) => s.course_id === offering.course_id).map((s) => s.skill_id) : [];
  const allowed = courseSkills.length ? new Set(courseSkills) : null;
  const course = allowed && offering ? db.courses.find((c) => c.id === offering.course_id) : undefined;
  const byChapter = new Map<string, { id: string; chapter: number; name: string; skills: { id: string; title: string }[] }>();
  for (const sk of catalog) {
    if (allowed && !allowed.has(sk.id)) continue;
    const ch = byChapter.get(sk.chapterId) ?? { id: sk.chapterId, chapter: sk.chapter, name: sk.area, skills: [] };
    ch.skills.push({ id: sk.id, title: sk.title });
    byChapter.set(sk.chapterId, ch);
  }
  return {
    chapters: [...byChapter.values()].sort((a, b) => a.chapter - b.chapter),
    course: course ? { code: course.code, title: course.title } : null,
  };
});

route("GET", "/api/faculty/assessments/:id/criteria", (ctx) => ({
  criteria: ctx.db.criteria.filter((c) => c.assessment_id === ctx.params.id).sort((a, b) => a.sort_order - b.sort_order),
}));

route("POST", "/api/faculty/assessments/:id/criteria", (ctx) => {
  if (!staffOnly(ctx)) return forbidden();
  const { db, body } = ctx;
  const quiz = db.quizzes.find((q) => q.id === ctx.params.id);
  if (!quiz) return notFound("Assessment not found");
  if (!canEdit(ctx, quiz)) return NOT_YOURS();
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) return json({ error: "Criteria name is required" }, 400);
  if (typeof body?.competency_id !== "string" || !body.competency_id.trim()) {
    return json({ error: "A skill area is required" }, 400);
  }
  const min = body?.min_questions === undefined ? 1 : Number(body.min_questions);
  const criterion = {
    id: newId(),
    assessment_id: quiz.id,
    name,
    weight: PROVISIONAL_CRITERION_WEIGHT,
    competency_id: body.competency_id,
    skill_id: typeof body?.skill_id === "string" && body.skill_id ? body.skill_id : null,
    // After the last one, as the server does.
    sort_order: Math.max(-1, ...db.criteria.filter((c) => c.assessment_id === quiz.id).map((c) => c.sort_order)) + 1,
    min_questions: Number.isInteger(min) && min >= 0 ? min : 1,
    created_at: new Date().toISOString(),
  };
  db.criteria.push(criterion);
  reweigh(ctx, quiz.id);
  return json({ criteria: criterion }, 201);
});

route("PATCH", "/api/faculty/assessment-criteria/:id", (ctx) => {
  if (!staffOnly(ctx)) return forbidden();
  const { db, body } = ctx;
  const c = db.criteria.find((x) => x.id === ctx.params.id);
  if (!c) return notFound("Criteria not found");
  const quiz = db.quizzes.find((q) => q.id === c.assessment_id);
  if (quiz && !canEdit(ctx, quiz)) return NOT_YOURS();
  if (typeof body?.name === "string" && body.name.trim()) c.name = body.name.trim();
  if (typeof body?.competency_id === "string") c.competency_id = body.competency_id;
  if (typeof body?.sort_order === "number") c.sort_order = body.sort_order;
  if (body?.min_questions !== undefined) c.min_questions = Number(body.min_questions) || 0;
  return { criteria: c };
});

route("DELETE", "/api/faculty/assessment-criteria/:id", (ctx) => {
  if (!staffOnly(ctx)) return forbidden();
  const { db } = ctx;
  const c = db.criteria.find((x) => x.id === ctx.params.id);
  if (!c) return notFound("Criteria not found");
  const quiz = db.quizzes.find((q) => q.id === c.assessment_id);
  if (quiz && !canEdit(ctx, quiz)) return NOT_YOURS();
  db.criteria = db.criteria.filter((x) => x.id !== c.id);
  for (const q of db.questions) if (q.criteria_id === c.id) q.criteria_id = null;
  reweigh(ctx, c.assessment_id);
  return { success: true };
});

// --- Questions -------------------------------------------------------------------

function parseQuestion(body: Record<string, unknown> | undefined) {
  const content = typeof body?.content === "string" ? body.content.trim() : "";
  if (!content) return { error: "Question content is required" };
  const options = Array.isArray(body?.options)
    ? (body.options as unknown[]).filter((o): o is string => typeof o === "string" && o.trim().length > 0)
    : [];
  const type = typeof body?.question_type === "string" ? body.question_type : "multiple_choice";
  if (type === "multiple_choice" && options.length < 2) return { error: "At least two options are required" };
  const correct = Number(body?.correct_index ?? 0);
  if (!Number.isInteger(correct) || correct < 0 || (options.length > 0 && correct >= options.length)) {
    return { error: "Invalid correct answer index" };
  }
  return {
    question: {
      content,
      options,
      correct_index: correct,
      question_type: type,
      points: Number(body?.points) || 10,
      explanation: typeof body?.explanation === "string" ? body.explanation.trim() : "",
      criteria_id: typeof body?.criteria_id === "string" && body.criteria_id ? body.criteria_id : null,
      competency_ids: Array.isArray(body?.competency_ids) ? (body.competency_ids as string[]) : [],
      skill_id: typeof body?.skill_id === "string" && body.skill_id ? body.skill_id : null,
    },
  };
}

route("POST", "/api/faculty/assessments/:id/questions", (ctx) => {
  if (!staffOnly(ctx)) return forbidden();
  const { db, body } = ctx;
  const quiz = db.quizzes.find((q) => q.id === ctx.params.id);
  if (!quiz) return notFound("Assessment not found");
  if (!canEdit(ctx, quiz)) return NOT_YOURS();
  const parsed = parseQuestion(body);
  if ("error" in parsed) return json({ error: parsed.error }, 400);
  const question = {
    id: newId(),
    assessment_id: quiz.id,
    position: questionsOf(ctx, quiz.id).length + 1,
    ...parsed.question!,
  };
  db.questions.push(question);
  reweigh(ctx, quiz.id);
  return json({ question }, 201);
});

route("PATCH", "/api/faculty/questions/:id", (ctx) => {
  if (!staffOnly(ctx)) return forbidden();
  const { db, body } = ctx;
  const q = db.questions.find((x) => x.id === ctx.params.id);
  if (!q) return notFound("Question not found");
  const quiz = db.quizzes.find((x) => x.id === q.assessment_id);
  if (quiz && !canEdit(ctx, quiz)) return NOT_YOURS();
  for (const key of ["content", "options", "correct_index", "question_type", "points", "explanation", "criteria_id", "competency_ids", "skill_id", "position"] as const) {
    if (body && key in body) (q as unknown as Record<string, unknown>)[key] = body[key];
  }
  reweigh(ctx, q.assessment_id);
  return { ok: true };
});

route("DELETE", "/api/faculty/questions/:id", (ctx) => {
  if (!staffOnly(ctx)) return forbidden();
  const { db } = ctx;
  const q = db.questions.find((x) => x.id === ctx.params.id);
  if (!q) return notFound("Question not found");
  const quiz = db.quizzes.find((x) => x.id === q.assessment_id);
  if (quiz && !canEdit(ctx, quiz)) return NOT_YOURS();
  db.questions = db.questions.filter((x) => x.id !== q.id);
  reweigh(ctx, q.assessment_id);
  return { ok: true };
});

/**
 * "AI" questions: drafts made from the Taylor's question bank for the chosen
 * skill, in the types asked for (multiple choice, true/false, identification,
 * essay), each placed on a criterion that is made when the quiz has none yet.
 */
route("POST", "/api/faculty/assessments/:id/questions/generate", async (ctx) => {
  if (!staffOnly(ctx)) return forbidden();
  const { body, db } = ctx;
  const quiz = db.quizzes.find((q) => q.id === ctx.params.id);
  if (!quiz) return notFound("Assessment not found");
  await sleep(1400);
  const count = Math.max(1, Math.min(10, Number(body?.count) || 5));
  const skill = typeof body?.skill_id === "string" && SKILL_QUESTIONS[body.skill_id] ? body.skill_id : null;
  const asked: unknown[] = Array.isArray(body?.question_types) ? body.question_types : [body?.question_type];
  const types = (["multiple_choice", "true_false", "short_answer", "essay"] as const).filter((t) => asked.includes(t));
  if (types.length === 0) types.push("multiple_choice");

  const source = skill
    ? SKILL_QUESTIONS[skill].map((q) => ({ ...q, skill }))
    : Object.entries(SKILL_QUESTIONS).flatMap(([id, qs]) => qs.slice(0, 2).map((q) => ({ ...q, skill: id })));
  const catalog = await listSkillSummaries();

  // The criterion for a skill's chapter (and the skill itself, when one was chosen).
  const criterionFor = (skillId: string, withSkill: boolean) => {
    const sk = catalog.find((c) => c.id === skillId);
    if (!sk) return null;
    const skillRef = withSkill ? skillId : null;
    const found = db.criteria.find(
      (c) => c.assessment_id === quiz.id && c.competency_id === sk.chapterId && ((c as { skill_id?: string | null }).skill_id ?? null) === skillRef,
    );
    if (found) return found.id;
    const label = `Chapter ${sk.chapter} · ${sk.area}`;
    const criterion = {
      id: newId(),
      assessment_id: quiz.id,
      name: withSkill ? `${label} · Skill ${skillId}` : label,
      weight: PROVISIONAL_CRITERION_WEIGHT,
      competency_id: sk.chapterId,
      skill_id: skillRef,
      sort_order: Math.max(-1, ...db.criteria.filter((c) => c.assessment_id === quiz.id).map((c) => c.sort_order)) + 1,
      min_questions: 1,
      created_at: new Date().toISOString(),
    };
    db.criteria.push(criterion);
    return criterion.id;
  };

  const intro = ["A patient on your unit needs this care.", "You are caring for a patient who is anxious about a procedure.", "A colleague asks you to double-check your work on a patient."];
  const questions = source.slice(0, count).map((q, i) => {
    const type = types[i % types.length];
    const right = q.options[q.correct_index] ?? "";
    const base = { competency_ids: [] as string[], criteria_id: criterionFor(q.skill, Boolean(skill)) };
    if (type === "essay") {
      return {
        ...base,
        content: `${intro[i % 3]} ${q.content} Describe what you would do, in order, and explain why each step matters.`,
        options: [],
        correct_index: 0,
        question_type: "essay",
        points: 10,
        explanation: `${q.explanation}\nA full answer: names the steps in a safe order, gives the rationale for each, and says what to document or report.`,
      };
    }
    if (type === "short_answer") {
      return { ...base, content: q.content, options: [right], correct_index: 0, question_type: "short_answer", points: 1, explanation: q.explanation };
    }
    if (type === "true_false") {
      // Alternate true and false statements from the same question.
      const wrong = q.options.find((_, k) => k !== q.correct_index) ?? right;
      const isTrue = i % 2 === 0;
      return {
        ...base,
        content: `True or false: ${isTrue ? right : wrong} (${q.content})`,
        options: ["True", "False"],
        correct_index: isTrue ? 0 : 1,
        question_type: "true_false",
        points: 1,
        explanation: q.explanation,
      };
    }
    return { ...base, content: q.content, options: q.options, correct_index: q.correct_index, question_type: "multiple_choice", points: 1, explanation: q.explanation };
  });
  reweigh(ctx, quiz.id);
  return { questions };
});

route("POST", "/api/faculty/assessments/:id/questions/generate-from-lesson", async (ctx) => {
  if (!staffOnly(ctx)) return forbidden();
  const { db } = ctx;
  const quiz = db.quizzes.find((q) => q.id === ctx.params.id);
  if (!quiz) return notFound("Assessment not found");
  await sleep(1800);
  const count = Math.max(1, Math.min(20, Number(ctx.body?.count) || 5));
  const pool = Object.values(SKILL_QUESTIONS).flat();
  pool.slice(0, count).forEach((q, i) => {
    db.questions.push({
      id: newId(),
      assessment_id: quiz.id,
      position: questionsOf(ctx, quiz.id).length + i + 1,
      content: q.content,
      options: q.options,
      correct_index: q.correct_index,
      question_type: "multiple_choice",
      points: 10,
      explanation: q.explanation,
      criteria_id: null,
      competency_ids: [],
    });
  });
  reweigh(ctx, quiz.id);
  return { saved: count };
});

// --- Assigning and results -----------------------------------------------------------

route("GET", "/api/faculty/assessments/:id/assign", (ctx) => {
  if (!staffOnly(ctx)) return forbidden();
  const scope = scopedIds(ctx);
  return {
    assignments: ctx.db.quizAssignments
      .filter((a) => a.assessment_id === ctx.params.id && scope.has(a.student_id))
      .map((a) => ({ student_id: a.student_id, deadline: a.deadline })),
  };
});

route("POST", "/api/faculty/assessments/:id/assign", (ctx) => {
  if (!staffOnly(ctx)) return forbidden();
  const { db, body, viewer } = ctx;
  const quiz = db.quizzes.find((q) => q.id === ctx.params.id);
  if (!quiz) return notFound("Assessment not found");
  // Assigning publishes it, so a draft must pass the publish checks first.
  if (!quiz.is_published) {
    const blockers = publishBlockers(ctx, quiz);
    if (blockers.length > 0) return json({ error: blockers[0].message, blockers }, 400);
  }
  const sectionIds: string[] = Array.isArray(body?.section_ids) ? body.section_ids : [];
  const studentIds: string[] = Array.isArray(body?.student_ids) ? body.student_ids : [];
  const teamIds: string[] = Array.isArray(body?.team_ids) ? body.team_ids : [];
  if (sectionIds.length === 0 && studentIds.length === 0 && teamIds.length === 0) {
    return json({ error: "Choose who gets this quiz" }, 400);
  }
  const teams = db.teams.filter((t) => teamIds.includes(t.id));
  if (ctx.role === "faculty" && teams.some((t) => t.faculty_id !== viewer.id)) {
    return json({ error: "You can only assign to groups you supervise" }, 403);
  }
  const own = new Set(manageableSections(db, ctx.role, viewer.id).map((s) => s.id));
  const outside = sectionIds.filter((id) => !own.has(id));
  if (outside.length > 0) return json({ error: "You can only assign to sections you handle", invalid: outside }, 403);
  const scope = scopedIds(ctx);
  const targets = new Set([
    ...studentIds.filter((id) => scope.has(id)),
    ...db.users.filter((u) => u.role === "student" && u.section_id && sectionIds.includes(u.section_id) && scope.has(u.id)).map((u) => u.id),
    ...db.users.filter((u) => u.role === "student" && u.team_id && teamIds.includes(u.team_id)).map((u) => u.id),
  ]);
  // Demo quizzes have no deadline of their own to inherit, so one is required.
  const deadlineCheck = parseDeadline(body?.deadline);
  if (!deadlineCheck.ok) return json({ error: deadlineCheck.error }, 400);
  const deadline = deadlineCheck.value;
  const already = new Set(db.quizAssignments.filter((a) => a.assessment_id === quiz.id).map((a) => a.student_id));
  for (const id of targets) {
    // Assigning again is how a group's deadline moves, as on the server.
    if (already.has(id)) {
      for (const a of db.quizAssignments) if (a.assessment_id === quiz.id && a.student_id === id) a.deadline = deadline;
      continue;
    }
    db.quizAssignments.push({
      id: newId(),
      assessment_id: quiz.id,
      student_id: id,
      assigned_by: viewer.id,
      assigned_at: new Date().toISOString(),
      deadline,
      status: "pending",
      required: body?.required !== false,
    });
  }
  const names = [...new Set([...sectionIds, ...teams.map((t) => t.section_id)])]
    .map((id) => sectionName(db, id))
    .filter((n): n is string => Boolean(n));
  const added = names.filter((n) => !quiz.target_sections.includes(n));
  quiz.target_sections = [...quiz.target_sections, ...added];
  // Assigning publishes it, as the server does.
  quiz.is_published = true;
  if (body?.max_attempts) quiz.max_attempts = Number(body.max_attempts);
  audit(db, viewer, "assessment.assign", "assessments", { message: `Assigned “${quiz.title}” to ${names.join(", ") || `${targets.size} student(s)`}` }, quiz.id);
  return { success: true, student_count: targets.size, added_sections: added };
});

route("GET", "/api/faculty/assessments/:id/essays", (ctx) => {
  if (!staffOnly(ctx)) return forbidden();
  const { db } = ctx;
  const quiz = db.quizzes.find((q) => q.id === ctx.params.id);
  if (!quiz) return notFound("Assessment not found");
  if (essaysOf(ctx, quiz.id).length === 0) return { attempts: [], enabled: true };
  const studentId = ctx.query.get("student_id");
  const scope = scopedIds(ctx);
  const tries = db.attempts
    .filter((a) => a.assessment_id === quiz.id && a.status === "submitted" && scope.has(a.student_id))
    .filter((a) => !studentId || a.student_id === studentId)
    .sort((a, b) => (b.submitted_at ?? "").localeCompare(a.submitted_at ?? ""));
  return {
    enabled: true,
    attempts: tries.map((a, i) => {
      const student = db.users.find((u) => u.id === a.student_id);
      const essay = essayAttempt(ctx, quiz.id, a, i);
      return {
        attempt_id: a.id,
        student_id: a.student_id,
        student_name: student?.name ?? "Student",
        student_email: student?.email ?? "",
        picture_url: student?.picture_url ?? null,
        sex: student?.sex ?? null,
        submitted_at: a.submitted_at,
        score: essay.score,
        awaiting_grading: essay.awaiting,
        essays: essay.rows,
      };
    }),
  };
});

route("GET", "/api/faculty/assessments/:id/answers", (ctx) => {
  if (!staffOnly(ctx)) return forbidden();
  const { db } = ctx;
  const quiz = db.quizzes.find((q) => q.id === ctx.params.id);
  if (!quiz) return notFound("Assessment not found");
  const studentId = ctx.query.get("student_id");
  if (!studentId) return json({ error: "student_id is required" }, 400);
  if (!scopedIds(ctx).has(studentId)) return notFound("Student not found");
  const tries = db.attempts
    .filter((a) => a.assessment_id === quiz.id && a.student_id === studentId && a.status === "submitted")
    .sort((a, b) => (b.submitted_at ?? "").localeCompare(a.submitted_at ?? ""));
  const questions = questionsOf(ctx, quiz.id);
  return {
    attempts: tries.map((a, t) => {
      // Demo tries keep only a score, so the answers are worked back from it:
      // as many right as the score says, the rest wrong, the same every visit.
      const checked = questions.filter((q) => q.question_type !== "essay");
      const right = Math.round(((a.score ?? 0) / 100) * checked.length);
      const wrong = new Set(checked.filter((_, i) => (i + t) % Math.max(1, checked.length) >= right).map((q) => q.id));
      return {
        attempt_id: a.id,
        submitted_at: a.submitted_at,
        score: a.score,
        time_taken_seconds: a.time_taken_seconds,
        answers: questions.map((q, i) => {
          if (q.question_type === "essay") {
            const essay = essayAttempt(ctx, quiz.id, a, t).rows.find((r) => r.question_id === q.id);
            const max = essay?.max_points ?? q.points ?? 10;
            const earned = essay?.points_awarded ?? null;
            return {
              question_id: q.id, position: q.position, type: "essay", question: q.content, options: [],
              selected_index: null, selected_text: null, correct_index: null, correct_text: null,
              is_correct: earned !== null && earned >= max * 0.75, explanation: q.explanation || null,
              time_spent_seconds: null, essay_points: earned, essay_max_points: max,
            };
          }
          const isWrong = wrong.has(q.id);
          const picked = isWrong ? (q.correct_index + 1) % Math.max(1, q.options.length) : q.correct_index;
          return {
            question_id: q.id, position: q.position, type: q.question_type, question: q.content, options: q.options,
            selected_index: picked, selected_text: q.options[picked] ?? null, correct_index: q.correct_index,
            correct_text: q.options[q.correct_index] ?? null, is_correct: !isWrong, explanation: q.explanation || null,
            time_spent_seconds: 20 + ((i * 7 + t) % 40), essay_points: null, essay_max_points: null,
          };
        }),
      };
    }),
  };
});

/** The AI's recommendation for essays it has not graded: the same grade it gives the ones it does. */
route("POST", "/api/faculty/attempts/:id/essays/suggest", async (ctx) => {
  if (!staffOnly(ctx)) return forbidden();
  const { db } = ctx;
  const attempt = db.attempts.find((a) => a.id === ctx.params.id);
  if (!attempt || !scopedIds(ctx).has(attempt.student_id)) return notFound("Attempt not found");
  await sleep(900);
  const rows = essayAttempt(ctx, attempt.assessment_id, attempt, 0).rows.filter((r) => r.points_awarded === null);
  return {
    suggestions: rows.map((r, i) => {
      const k = i % DEMO_AI_SHARES.length;
      return { question_id: r.question_id, points: Math.round(r.max_points * DEMO_AI_SHARES[k]), feedback: DEMO_AI_FEEDBACK[k] };
    }),
  };
});

route("POST", "/api/faculty/attempts/:id/essays", (ctx) => {
  if (!staffOnly(ctx)) return forbidden();
  const { db, body } = ctx;
  const attempt = db.attempts.find((a) => a.id === ctx.params.id);
  if (!attempt || !scopedIds(ctx).has(attempt.student_id)) return notFound("Attempt not found");
  const essays = essaysOf(ctx, attempt.assessment_id);
  const grades = Array.isArray(body?.grades) ? (body.grades as { question_id?: unknown; points?: unknown; feedback?: unknown }[]) : [];
  if (grades.length === 0) return json({ error: "Send at least one grade" }, 400);
  const now = new Date().toISOString();
  for (const g of grades) {
    const q = essays.find((e) => e.id === g.question_id);
    if (!q) return json({ error: "That essay is not on this attempt" }, 400);
    const max = q.points || 10;
    const points = Number(g.points);
    if (!Number.isInteger(points) || points < 0 || points > max) {
      return json({ error: `Give a whole number of points from 0 to ${max}` }, 400);
    }
    const feedback = typeof g.feedback === "string" && g.feedback.trim() ? g.feedback.trim() : null;
    essayGrades.set(essayKey(attempt.id, q.id), { points, feedback, graded_at: now });
  }
  const index = db.attempts
    .filter((a) => a.assessment_id === attempt.assessment_id && a.student_id === attempt.student_id && a.status === "submitted")
    .sort((a, b) => (b.submitted_at ?? "").localeCompare(a.submitted_at ?? ""))
    .findIndex((a) => a.id === attempt.id);
  const result = essayAttempt(ctx, attempt.assessment_id, attempt, Math.max(0, index));
  return { score: result.score, awaiting_grading: result.awaiting };
});

route("GET", "/api/faculty/assessments/:id/results", (ctx) => {
  if (!staffOnly(ctx)) return forbidden();
  const { db } = ctx;
  const quiz = db.quizzes.find((q) => q.id === ctx.params.id);
  if (!quiz) return notFound("Assessment not found");
  const scope = visibleStudents(db, ctx.role, ctx.viewer.id);
  const assigned = new Set(db.quizAssignments.filter((a) => a.assessment_id === quiz.id).map((a) => a.student_id));
  const attemptsOf = (id: string) => db.attempts.filter((a) => a.assessment_id === quiz.id && a.student_id === id);
  const hasAssignments = scope.some((s) => assigned.has(s.id));
  const inScope = scope
    .filter((s) => {
      if (assigned.has(s.id) || attemptsOf(s.id).length > 0) return true;
      if (hasAssignments) return false;
      if (quiz.target_sections.length === 0) return true;
      return quiz.target_sections.includes(sectionName(db, s.section_id) ?? "");
    })
    .sort(byName);
  const results = inScope.map((s) => {
    const attempts = attemptsOf(s.id);
    const submitted = attempts
      .filter((a) => a.status === "submitted")
      .sort((a, b) => (b.submitted_at ?? "").localeCompare(a.submitted_at ?? ""));
    const latest = submitted[0] ?? null;
    const essayTries = essaysOf(ctx, quiz.id).length
      ? submitted.map((a, i) => ({ ...a, ...essayAttempt(ctx, quiz.id, a, i) }))
      : [];
    // A try with an essay still to grade counts once it is graded.
    const scores = (essayTries.length ? essayTries.filter((a) => !a.awaiting) : submitted)
      .map((a) => a.score)
      .filter((x): x is number => x !== null);
    return {
      to_grade: essayTries.filter((a) => a.awaiting).length,
      student_id: s.id,
      name: s.name,
      email: s.email,
      picture_url: s.picture_url,
      sex: s.sex,
      section: sectionName(db, s.section_id),
      team_id: s.team_id,
      team_label: teamLabel(db, s.team_id),
      status: submitted.length ? "submitted" : attempts.some((a) => a.status === "in_progress") ? "in_progress" : "not_started",
      attempt_count: attempts.length,
      submitted_count: submitted.length,
      grade: quizGrade(scores),
      latest_score: latest?.score ?? null,
      latest_submitted_at: latest?.submitted_at ?? null,
      latest_time_taken_seconds: latest?.time_taken_seconds ?? null,
      latest_late: Boolean(quiz.time_limit_seconds && latest?.time_taken_seconds && latest.time_taken_seconds > quiz.time_limit_seconds),
    };
  });
  const average = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
  const groups = new Map<string, typeof results>();
  for (const r of results) if (r.team_id) groups.set(r.team_id, [...(groups.get(r.team_id) ?? []), r]);
  const graded = results.map((r) => r.grade).filter((x): x is number => x !== null);
  return {
    assessment: {
      id: quiz.id,
      title: quiz.title,
      total_questions: quiz.total_questions,
      max_attempts: quiz.max_attempts,
      target_sections: quiz.target_sections,
      is_published: quiz.is_published,
      time_limit_seconds: quiz.time_limit_seconds,
    },
    results,
    audience: hasAssignments ? "assigned" : "visibility",
    has_essays: essaysOf(ctx, quiz.id).length > 0,
    summary: {
      to_grade: results.reduce((sum, r) => sum + r.to_grade, 0),
      total: results.length,
      submitted: results.filter((r) => r.status === "submitted").length,
      in_progress: results.filter((r) => r.status === "in_progress").length,
      not_started: results.filter((r) => r.status === "not_started").length,
      average_score: average(graded),
    },
    groups: [...groups.entries()]
      .map(([teamId, rows]) => ({
        team_id: teamId,
        label: rows[0].team_label ?? "Group",
        members: rows.length,
        submitted: rows.filter((r) => r.status === "submitted").length,
        average_score: average(rows.map((r) => r.grade).filter((x): x is number => x !== null)),
      }))
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true })),
  };
});

route("GET", "/api/faculty/sections", (ctx) => {
  if (!staffOnly(ctx)) return forbidden();
  const sections = visibleSections(ctx.db, ctx.role, ctx.viewer.id);
  return {
    sections: sections.map((s) => ({ id: s.id, name: s.name })),
  };
});
