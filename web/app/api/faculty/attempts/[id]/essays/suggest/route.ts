import { NextRequest, NextResponse } from 'next/server';
import { readSession } from '@/app/lib/auth/session';
import { getSupabaseAdmin } from '@/app/lib/supabase/server';
import { canSeeStudent } from '@/app/lib/admin-scope';
import { quizInDeanScope } from '@/app/lib/assessment-access';
import { hasAiConsent } from '@/app/lib/ai-consent';
import { gradeEssayWithAI } from '@/app/lib/essay-ai';
import { isMissingEssayTable } from '@/app/lib/essay-grading';

// Reading several essays can take a while.
export const maxDuration = 60;

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * POST: the AI's recommended points and feedback for the essays on this
 * attempt that have no grade yet, for the instructor to check. Nothing is
 * saved: the instructor's own Save is what grades the essay.
 *
 * An essay is left ungraded when the student has not allowed AI or the AI was
 * down when they handed it in. The same rule holds here: without the student's
 * consent their answer is not sent to the AI, and `reason` says so.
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
      .select('question_id, answer_text, max_points, points_awarded')
      .eq('attempt_id', attemptId)
      .is('points_awarded', null);
    if (error) {
      if (isMissingEssayTable(error)) return NextResponse.json({ suggestions: [], reason: 'unavailable' });
      throw error;
    }
    // A blank essay is already graded 0, so what is left has something to read.
    const written = (essays ?? []).filter((e) => (e.answer_text as string).trim().length > 0);
    if (written.length === 0) return NextResponse.json({ suggestions: [] });

    if (!(await hasAiConsent(supabase, attempt.student_id as string))) {
      return NextResponse.json({ suggestions: [], reason: 'no_consent' });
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
    const suggestions = results.flatMap((r, i) =>
      r.status === 'fulfilled'
        ? [{ question_id: written[i].question_id as string, points: r.value.points, feedback: r.value.feedback }]
        : [],
    );
    if (suggestions.length === 0) {
      console.error('AI essay recommendation failed for attempt', attemptId);
      return NextResponse.json({ suggestions: [], reason: 'unavailable' });
    }
    return NextResponse.json({ suggestions });
  } catch (err) {
    console.error('Recommend essay grades failed', err);
    return NextResponse.json({ error: 'Unable to get a recommendation' }, { status: 500 });
  }
}
