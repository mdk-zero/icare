import { NextRequest, NextResponse } from 'next/server';
import { readSession } from '@/app/lib/auth/session';
import { getSupabaseAdmin } from '@/app/lib/supabase/server';
import { canSeeStudent } from '@/app/lib/admin-scope';
import { quizInDeanScope } from '@/app/lib/assessment-access';
import { hasAiConsent } from '@/app/lib/ai-consent';
import { gradeEssayWithAI } from '@/app/lib/essay-ai';
import { isMissingEssayTable, regradeAttempt } from '@/app/lib/essay-grading';

// Reading several essays can take a while.
export const maxDuration = 60;

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * POST: the AI scores the essays on this attempt that it has not scored yet
 * (it was unreachable when the student handed the quiz in) and saves its
 * grades, for the instructor to review. A grade that is already there, the
 * AI's or an instructor's, is never replaced. The attempt is scored again.
 *
 * Students must allow AI to use the app, so an essay always has consent behind
 * it. The check stays anyway: a student's answer is never sent to the AI
 * without their yes, and `reason` says so if there is none.
 */
export async function POST(_request: NextRequest, { params }: RouteParams) {
  const session = await readSession();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!['faculty', 'admin'].includes(session.role)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const { id: attemptId } = await params;

  try {
    const supabase = getSupabaseAdmin();
    const { data: attempt } = await supabase
      .from('assessment_attempts')
      .select('id, assessment_id, student_id, status')
      .eq('id', attemptId)
      .maybeSingle();
    if (
      !attempt ||
      attempt.status !== 'submitted' ||
      !(await canSeeStudent(supabase, session, attempt.student_id as string)) ||
      !(await quizInDeanScope(supabase, session, attempt.assessment_id as string))
    ) {
      return NextResponse.json({ error: 'Attempt not found' }, { status: 404 });
    }

    const { data: essays, error } = await supabase
      .from('essay_answers')
      .select('question_id, answer_text, max_points')
      .eq('attempt_id', attemptId)
      .is('points_awarded', null);
    if (error) {
      if (isMissingEssayTable(error)) return NextResponse.json({ graded: 0, reason: 'unavailable' });
      throw error;
    }
    // A blank essay is already graded 0, so what is left has something to read.
    const written = (essays ?? []).filter((e) => (e.answer_text as string).trim().length > 0);
    if (written.length === 0) return NextResponse.json({ graded: 0 });

    if (!(await hasAiConsent(supabase, attempt.student_id as string))) {
      return NextResponse.json({ graded: 0, reason: 'no_consent' });
    }

    const { data: questions } = await supabase
      .from('questions')
      .select('id, content, explanation')
      .in('id', written.map((e) => e.question_id as string));
    const questionById = new Map(
      ((questions ?? []) as { id: string; content: string; explanation: string | null }[]).map((q) => [q.id, q]),
    );

    const results = await Promise.allSettled(
      written.map((e) => {
        const q = questionById.get(e.question_id as string);
        return gradeEssayWithAI({
          question: q?.content ?? '',
          guidance: q?.explanation?.trim() || null,
          answer: e.answer_text as string,
          maxPoints: e.max_points as number,
        });
      }),
    );

    const gradedAt = new Date().toISOString();
    let graded = 0;
    for (const [i, result] of results.entries()) {
      if (result.status === 'rejected') {
        console.error('AI essay grading failed for attempt', attemptId, result.reason);
        continue;
      }
      // Only an ungraded essay: a grade that arrived meanwhile stays.
      const { data: saved, error: saveError } = await supabase
        .from('essay_answers')
        .update({
          points_awarded: result.value.points,
          feedback: result.value.feedback || null,
          graded_by: null,
          graded_at: gradedAt,
        })
        .eq('attempt_id', attemptId)
        .eq('question_id', written[i].question_id as string)
        .is('points_awarded', null)
        .select('id');
      if (saveError) console.error('Failed to save the AI essay grade', attemptId, saveError);
      else if (saved && saved.length > 0) graded += 1;
    }
    if (graded === 0) return NextResponse.json({ graded: 0, reason: 'unavailable' });

    const regraded = await regradeAttempt(supabase, attemptId);
    return NextResponse.json({ graded, score: regraded?.score ?? null, awaiting_grading: regraded?.awaiting ?? false });
  } catch (err) {
    console.error('AI essay grading failed', err);
    return NextResponse.json({ error: 'Unable to score the essays' }, { status: 500 });
  }
}
