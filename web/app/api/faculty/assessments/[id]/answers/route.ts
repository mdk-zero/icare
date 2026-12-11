import { NextRequest, NextResponse } from 'next/server';
import { readSession } from '@/app/lib/auth/session';
import { getSupabaseAdmin } from '@/app/lib/supabase/server';
import { canSeeStudent } from '@/app/lib/admin-scope';
import { quizInDeanScope } from '@/app/lib/assessment-access';
import { SHORT_ANSWER, acceptedAnswers } from '@/app/lib/short-answer';
import { isMissingEssayTable } from '@/app/lib/essay-grading';

/**
 * GET ?student_id=: one student's answers on this quiz, a try at a time, newest
 * first, so an instructor can check how a score came about. Each answer comes
 * with its question, what the student chose, the right answer and the
 * explanation. Review quizzes past the attempt limit (083) have another
 * status, so they are left out, as they are from the grade. A typed short answer is not kept, only whether it
 * was right, and an essay is read in the essay grader.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await readSession();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!['faculty', 'admin'].includes(session.role)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const { id } = await params;
  const studentId = request.nextUrl.searchParams.get('student_id');
  if (!studentId) return NextResponse.json({ error: 'student_id is required' }, { status: 400 });

  try {
    const supabase = getSupabaseAdmin();
    if (
      !(await quizInDeanScope(supabase, session, id)) ||
      !(await canSeeStudent(supabase, session, studentId))
    ) {
      return NextResponse.json({ error: 'Student not found' }, { status: 404 });
    }

    const { data: attempts, error: attemptsError } = await supabase
      .from('assessment_attempts')
      .select('id, score, submitted_at, time_taken_seconds')
      .eq('assessment_id', id)
      .eq('student_id', studentId)
      .eq('status', 'submitted')
      .order('submitted_at', { ascending: false });
    if (attemptsError) throw attemptsError;
    const tries = attempts ?? [];
    if (tries.length === 0) return NextResponse.json({ attempts: [] });

    const attemptIds = tries.map((a) => a.id as string);
    const { data: answers, error: answersError } = await supabase
      .from('attempt_answers')
      .select('attempt_id, question_id, selected_index, is_correct, time_spent_seconds')
      .in('attempt_id', attemptIds);
    if (answersError) throw answersError;

    const questionIds = [...new Set((answers ?? []).map((a) => a.question_id as string))];
    const { data: questions, error: questionsError } = questionIds.length
      ? await supabase
          .from('questions')
          .select('id, content, options, correct_index, explanation, position, question_type')
          .in('id', questionIds)
      : { data: [], error: null };
    if (questionsError) throw questionsError;
    const questionById = new Map(
      ((questions ?? []) as {
        id: string;
        content: string;
        options: unknown;
        correct_index: number;
        explanation: string | null;
        position: number;
        question_type: string;
      }[]).map((q) => [q.id, q]),
    );

    // Essay points, so an essay row shows what it earned. Before 097 there is no table.
    const essayByKey = new Map<string, { max_points: number; points_awarded: number | null }>();
    const { data: essays, error: essaysError } = await supabase
      .from('essay_answers')
      .select('attempt_id, question_id, max_points, points_awarded')
      .in('attempt_id', attemptIds);
    if (essaysError && !isMissingEssayTable(essaysError)) throw essaysError;
    for (const e of essays ?? []) {
      essayByKey.set(`${e.attempt_id}:${e.question_id}`, {
        max_points: e.max_points as number,
        points_awarded: e.points_awarded as number | null,
      });
    }

    const result = tries.map((attempt) => {
      const rows = (answers ?? [])
        .filter((a) => a.attempt_id === attempt.id)
        .map((a) => {
          const q = questionById.get(a.question_id as string);
          if (!q) return null;
          const type = q.question_type;
          const options = type === SHORT_ANSWER || type === 'essay' || !Array.isArray(q.options) ? [] : (q.options as string[]);
          const selected = a.selected_index as number | null;
          const essay = essayByKey.get(`${attempt.id}:${q.id}`) ?? null;
          return {
            question_id: q.id,
            position: q.position,
            type,
            question: q.content,
            options,
            selected_index: selected,
            selected_text: selected !== null ? (options[selected] ?? null) : null,
            correct_index: type === SHORT_ANSWER || type === 'essay' ? null : q.correct_index,
            correct_text:
              type === SHORT_ANSWER
                ? (acceptedAnswers(q.options, q.explanation)[0] ?? null)
                : type === 'essay'
                  ? null
                  : (options[q.correct_index] ?? null),
            is_correct: Boolean(a.is_correct),
            explanation: q.explanation?.trim() || null,
            time_spent_seconds: (a.time_spent_seconds as number | null) ?? null,
            essay_points: essay?.points_awarded ?? null,
            essay_max_points: essay?.max_points ?? null,
          };
        })
        .filter((r): r is NonNullable<typeof r> => r !== null)
        .sort((x, y) => x.position - y.position);
      return {
        attempt_id: attempt.id as string,
        submitted_at: attempt.submitted_at as string | null,
        score: attempt.score === null ? null : Number(attempt.score),
        time_taken_seconds: attempt.time_taken_seconds as number | null,
        answers: rows,
      };
    });

    return NextResponse.json({ attempts: result });
  } catch (err) {
    console.error('List quiz answers failed', err);
    return NextResponse.json({ error: 'Unable to load the answers' }, { status: 500 });
  }
}
