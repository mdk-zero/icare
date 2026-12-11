import { NextRequest, NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { readSession } from '@/app/lib/auth/session';
import { getSupabaseAdmin } from '@/app/lib/supabase/server';
import { callAI, aiErrorResponse } from '@/app/lib/ai/generate';
import { getSkills, isSkillId, type SkillDetail } from '@/app/lib/taylor-skills';
import { ACTIVE_SKILL_AREA_IDS, TAYLORS_CHAPTERS } from '@/scripts/taylors-chapters';
import { guardAssessmentEdit } from '@/app/lib/assessment-access';
import { ESSAY, ESSAY_DEFAULT_POINTS } from '@/app/lib/essay';
import { SHORT_ANSWER } from '@/app/lib/short-answer';
import { PROVISIONAL_CRITERION_WEIGHT } from '@/app/lib/criteria-weights';

interface RouteParams {
  params: Promise<{ id: string }>;
}

const MAX_QUESTIONS = 10;

const MULTIPLE_CHOICE = 'multiple_choice';
const TRUE_FALSE = 'true_false';
const TYPES = [MULTIPLE_CHOICE, TRUE_FALSE, SHORT_ANSWER, ESSAY] as const;
type QuestionType = (typeof TYPES)[number];

interface GeneratedDraft {
  content: string;
  options: string[];
  correct_index: number;
  question_type: string;
  points: number;
  explanation: string;
  competency_ids: string[];
  /** The criterion this question is scored under, so it is never left unassigned. */
  criteria_id?: string | null;
}

/** The types asked for: `question_types` (a list) or `question_type` (one); multiple choice when neither. */
function requestedTypes(body: { question_types?: unknown; question_type?: unknown }): QuestionType[] {
  const raw = Array.isArray(body.question_types) ? body.question_types : [body.question_type];
  const picked = TYPES.filter((t) => raw.includes(t));
  return picked.length > 0 ? picked : [MULTIPLE_CHOICE];
}

const TYPE_RULES: Record<QuestionType, string> = {
  [MULTIPLE_CHOICE]:
    '"multiple_choice": "options" has exactly 4 plausible options, only one correct; "correct_index" is its 0-based position. Vary which index is correct.',
  [TRUE_FALSE]:
    '"true_false": a statement that is clearly true or clearly false. "options" is exactly ["True", "False"]; "correct_index" is 0 for true, 1 for false. Mix true and false answers.',
  [SHORT_ANSWER]:
    '"short_answer" (identification): a question with one short, definite answer of one to four words (a term, a name, a value). "options" lists the accepted answers, spellings and synonyms (1 to 4 entries); "correct_index" is 0.',
  [ESSAY]:
    '"essay": a short, realistic clinical scenario (2-4 sentences: the patient, the setting and what has happened) followed by a question answered in a written paragraph, such as what the student would do, in what order and why. "options" is []; "correct_index" is 0. Its "explanation" is the grading notes for the instructor and the AI grader, listing what a complete answer covers, one point per line.',
};

/** How the model is told to mix the types asked for. */
function typeInstructions(types: QuestionType[], count: number): string {
  const mix =
    types.length === 1
      ? `Every question is "${types[0]}".`
      : `Use these types, spread as evenly as ${count} questions allow, and use every type at least once when ${count} is ${types.length} or more: ${types.map((t) => `"${t}"`).join(', ')}.`;
  return `${mix}

Each question has a "type" and its fields depend on the type:
${types.map((t) => `- ${TYPE_RULES[t]}`).join('\n')}`;
}

const QUESTION_SHAPE = `{
  "questions": [
    {
      "type": "one of the types above",
      "content": "the question text",
      "options": [],
      "correct_index": 0,
      "explanation": "EXPLANATION_HINT"
    }
  ]
}`;

/**
 * Prompt for questions written from one Taylor's skill checklist. Each
 * question tests one numbered step (an essay, a run of them), and its
 * explanation opens by citing it, the same convention the seeded skill
 * assessments follow.
 */
function buildSkillPrompt(skill: SkillDetail, topic: string, count: number, types: QuestionType[]): string {
  const steps = skill.steps
    .map((st) => `${st.section ? `[${st.section}] ` : ''}Step ${st.stepNo}: ${st.text}`)
    .join('\n');
  return `You are a clinical nursing educator writing a quiz for nursing students. Every question must be answerable from this Taylor's skill checklist alone:

Skill ${skill.id}: ${skill.title}
Goal: ${skill.goal}
${steps}
${topic ? `\nFaculty focus request: "${topic.replace(/"/g, '\\"')}"\n` : ''}
Write exactly ${count} questions, each testing one step (or two adjacent steps) of the checklist above; an essay may build on several. Prefer steps that carry a specific technique, sequence, number, or safety check over generic steps like hand hygiene. ${typeInstructions(types, count)}

Return ONLY a valid JSON object, no markdown:

${QUESTION_SHAPE.replace('EXPLANATION_HINT', `Skill ${skill.id}, step N: what the checklist says, in one or two sentences`)}

Rules:
- The correct answer must be what the checklist says; wrong options must be plausible but contradict it.
- Every explanation MUST start with "Skill ${skill.id}, step " (or "steps ") and the step number it comes from${skill.steps.some((st) => st.section) ? ' (name the variant for a variant step, e.g. "Skill 1-1, oral step 12")' : ''}.
- Never mention "the checklist" or "the book" in the question itself; write it as a clinical question.`;
}

function buildPrompt(
  assessment: { title: string; description: string; category: string },
  competencyNames: string[],
  topic: string,
  count: number,
  types: QuestionType[],
): string {
  return `You are a clinical nursing education expert writing exam questions for nursing students.

Assessment context:
- Title: ${assessment.title}
- Category: ${assessment.category}${assessment.description ? `\n- Description: ${assessment.description}` : ''}${topic ? `\n- Instructor focus request: "${topic.replace(/"/g, '\\"')}"` : ''}

Write exactly ${count} questions. ${typeInstructions(types, count)}

Return ONLY a valid JSON object with this exact structure (no markdown):

${QUESTION_SHAPE.replace('EXPLANATION_HINT', 'why the correct answer is right').replace('"explanation"', '"competency": "exactly one name from the competency list below",\n      "explanation"')}

Competency list: ${competencyNames.length > 0 ? competencyNames.join(', ') : '(none defined)'}

Guidelines:
- Questions must match the assessment's category and be clinically accurate.
- Explanations should teach, briefly citing the clinical rationale.
- Every question names the one competency from the list it tests; never invent a name outside the list.`;
}

/**
 * The model's questions, checked type by type. A question that does not fit
 * its type (a missing answer, an out-of-range index) is dropped rather than
 * repaired. `fallbackType` is for an answer that names no type.
 */
function sanitizeDrafts(
  input: Record<string, unknown>,
  competencies: { id: string; name: string }[],
  allowed: QuestionType[],
): GeneratedDraft[] {
  const rawQuestions = Array.isArray(input.questions) ? input.questions : [];
  const byName = new Map(competencies.map((c) => [c.name.trim().toLowerCase(), c.id]));
  const drafts: GeneratedDraft[] = [];

  for (const raw of rawQuestions) {
    if (!raw || typeof raw !== 'object') continue;
    const q = raw as Record<string, unknown>;
    const content = typeof q.content === 'string' ? q.content.trim() : '';
    if (!content) continue;
    const type = (typeof q.type === 'string' && (allowed as string[]).includes(q.type) ? q.type : allowed[0]) as QuestionType;
    const listed = Array.isArray(q.options)
      ? q.options.filter((o): o is string => typeof o === 'string' && o.trim().length > 0).map((o) => o.trim())
      : [];
    const correctIndex = Number(q.correct_index);
    const explanation = typeof q.explanation === 'string' ? q.explanation.trim() : '';

    let options: string[];
    let correct: number;
    let points = 1;
    if (type === ESSAY) {
      options = [];
      correct = 0;
      points = ESSAY_DEFAULT_POINTS;
    } else if (type === SHORT_ANSWER) {
      if (listed.length === 0) continue;
      options = listed.slice(0, 4);
      correct = 0;
    } else if (type === TRUE_FALSE) {
      if (correctIndex !== 0 && correctIndex !== 1) continue;
      options = ['True', 'False'];
      correct = correctIndex;
    } else {
      if (listed.length < 2) continue;
      if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex >= listed.length) continue;
      options = listed;
      correct = correctIndex;
    }

    const competencyId =
      typeof q.competency === 'string' ? byName.get(q.competency.trim().toLowerCase()) : undefined;
    drafts.push({
      content,
      options,
      correct_index: correct,
      question_type: type,
      points,
      explanation,
      competency_ids: competencyId ? [competencyId] : [],
    });
  }

  return drafts.slice(0, MAX_QUESTIONS);
}

/**
 * The criterion a question is scored under for this skill area (and skill, when
 * there is one), made when the quiz has none yet. A quiz made on the New Quiz
 * page starts with no criteria, so without this every generated question would
 * arrive unassigned, and unassigned questions are never served.
 */
async function ensureCriterion(
  supabase: SupabaseClient,
  assessmentId: string,
  target: { competencyId: string; skillId: string | null },
): Promise<string | null> {
  const find = async () => {
    const { data } = await supabase
      .from('assessment_criteria')
      .select('id, competency_id, skill_id')
      .eq('assessment_id', assessmentId);
    return (data ?? []).find(
      (c) => c.competency_id === target.competencyId && ((c.skill_id as string | null) ?? null) === target.skillId,
    );
  };
  const existing = await find();
  if (existing) return existing.id as string;

  const chapter = TAYLORS_CHAPTERS.find((c) => c.id === target.competencyId);
  if (!chapter) return null;
  const label = `Chapter ${chapter.chapter} · ${chapter.name}`;

  const { data: last } = await supabase
    .from('assessment_criteria')
    .select('sort_order')
    .eq('assessment_id', assessmentId)
    .order('sort_order', { ascending: false })
    .limit(1)
    .maybeSingle();
  const { data, error } = await supabase
    .from('assessment_criteria')
    .insert({
      assessment_id: assessmentId,
      name: target.skillId ? `${label} · Skill ${target.skillId}` : label,
      weight: PROVISIONAL_CRITERION_WEIGHT,
      competency_id: target.competencyId,
      skill_id: target.skillId,
      sort_order: last ? Number(last.sort_order) + 1 : 0,
      min_questions: 1,
    })
    .select('id')
    .single();
  if (error) {
    // A parallel request may have made it first.
    console.error('Failed to create the criterion for generated questions', error);
    return ((await find())?.id as string | undefined) ?? null;
  }
  return data.id as string;
}

export async function POST(request: NextRequest, { params }: RouteParams) {
  const session = await readSession();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!['faculty', 'admin'].includes(session.role)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const { id: assessmentId } = await params;

  let body: { topic?: unknown; count?: unknown; skill_id?: unknown; question_type?: unknown; question_types?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const types = requestedTypes(body);
  const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
  const requested = Number(body.count);
  const count = Number.isInteger(requested)
    ? Math.min(Math.max(requested, 1), MAX_QUESTIONS)
    : 5;

  try {
    const supabase = getSupabaseAdmin();
    const denied = await guardAssessmentEdit(supabase, session, { assessmentId });
    if (denied) return denied;

    const [{ data: assessment }, { data: competencies }] = await Promise.all([
      supabase
        .from('assessments')
        .select('title, description, category')
        .eq('id', assessmentId)
        .maybeSingle(),
      supabase.from('competency_areas').select('id, name').in('id', [...ACTIVE_SKILL_AREA_IDS]).order('name'),
    ]);

    if (!assessment) {
      return NextResponse.json({ error: 'Assessment not found' }, { status: 404 });
    }

    const competencyList = (competencies ?? []) as { id: string; name: string }[];
    const unusable = NextResponse.json(
      { error: 'The AI response did not contain usable questions. Please try again.' },
      { status: 502 },
    );

    // Written from one skill's checklist: every question cites its step, is
    // tagged with the skill's area, and goes to the criterion for that skill.
    if (isSkillId(body.skill_id)) {
      const [skill] = await getSkills(supabase, [body.skill_id]);
      const raw = await callAI(buildSkillPrompt(skill, topic, count, types));
      const citation = `Skill ${skill.id}`;
      const drafts = sanitizeDrafts(raw, [], types);
      if (drafts.length === 0) return unusable;
      const criterionId = await ensureCriterion(supabase, assessmentId, {
        competencyId: skill.chapterId,
        skillId: skill.id,
      });
      const questions = drafts.map((q) => ({
        ...q,
        explanation: q.explanation.startsWith(citation) ? q.explanation : `${citation}: ${q.explanation}`,
        competency_ids: [skill.chapterId],
        criteria_id: criterionId,
      }));
      return NextResponse.json({ questions });
    }

    const generated = await callAI(
      buildPrompt(
        assessment as { title: string; description: string; category: string },
        competencyList.map((c) => c.name),
        topic,
        count,
        types,
      ),
    );

    const drafts = sanitizeDrafts(generated, competencyList, types);
    if (drafts.length === 0) return unusable;

    // Each question goes to the whole-area criterion for the competency the AI
    // chose. One that named none goes to the quiz's only criterion, if it has
    // just one; otherwise it stays unassigned for the instructor to place.
    const { data: existing } = await supabase
      .from('assessment_criteria')
      .select('id')
      .eq('assessment_id', assessmentId);
    const onlyCriterion = (existing ?? []).length === 1 ? ((existing ?? [])[0].id as string) : null;
    const made = new Map<string, string | null>();
    const questions = [];
    for (const q of drafts) {
      const competencyId = q.competency_ids[0];
      let criterionId: string | null = onlyCriterion;
      if (competencyId) {
        if (!made.has(competencyId)) {
          made.set(competencyId, await ensureCriterion(supabase, assessmentId, { competencyId, skillId: null }));
        }
        criterionId = made.get(competencyId) ?? onlyCriterion;
      }
      questions.push({ ...q, criteria_id: criterionId });
    }

    // Drafts only — nothing is persisted until faculty reviews and saves each one.
    return NextResponse.json({ questions });
  } catch (err) {
    console.error('Generate AI questions failed', err);
    const { error, status } = aiErrorResponse(err, 'questions');
    return NextResponse.json({ error }, { status });
  }
}
