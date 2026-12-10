import { NextRequest, NextResponse } from 'next/server';
import { readSession } from '@/app/lib/auth/session';
import { getSupabaseAdmin } from '@/app/lib/supabase/server';
import { fetchTaskSteps } from '@/app/lib/scenario-tasks';
import { insertNotifications } from '@/app/lib/notify';
import { PEER_REVIEW_NEEDS_MIGRATION, canPeerReview, cleanPeerReview, isMissingPeerTable } from '@/app/lib/peer-review';
import { deniedResponse, loadPeerTarget, mayViewPeer } from '@/app/lib/peer-review-server';

interface RouteParams {
  params: Promise<{ assignmentId: string }>;
}

const migrationNeeded = () => NextResponse.json({ error: PEER_REVIEW_NEEDS_MIGRATION }, { status: 503 });

/** The skills and steps of a groupmate's Return Demonstration: the checklist only, never the instructor's grades. */
async function checklist(supabase: ReturnType<typeof getSupabaseAdmin>, scenarioId: string) {
  const { data: tasks, error } = await supabase
    .from('scenario_tasks')
    .select('id, title, description, sort_order')
    .eq('scenario_id', scenarioId)
    .order('sort_order', { ascending: true });
  if (error) throw new Error(error.message);
  const steps = await fetchTaskSteps(supabase, (tasks ?? []).map((t) => t.id as string));
  if (steps.error) throw new Error(steps.error.message ?? 'steps');
  return {
    steps: steps.steps,
    tasks: (tasks ?? []).map((t) => ({
      id: t.id as string,
      title: t.title as string,
      description: (t.description as string | null) ?? null,
      steps: steps.steps.filter((s) => s.task_id === t.id).map((s) => ({ id: s.id, title: s.title })),
    })),
  };
}

// GET /api/student/peer-reviews/:assignmentId — a groupmate's checklist with
// the student's own review of it (migration 101).
export async function GET(_request: NextRequest, { params }: RouteParams) {
  const session = await readSession();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (session.role !== 'student') return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const { assignmentId } = await params;

  try {
    const supabase = getSupabaseAdmin();
    const target = await loadPeerTarget(supabase, session.uid, assignmentId);
    if (!target) return NextResponse.json({ error: 'Assignment not found' }, { status: 404 });
    const view = mayViewPeer(target);
    if (!view.ok) return deniedResponse(view.reason);

    const [list, reviewee, scenario, mine] = await Promise.all([
      checklist(supabase, target.assignment.scenario_id),
      supabase.from('users').select('name').eq('id', target.assignment.student_id).maybeSingle(),
      supabase.from('scenarios').select('title').eq('id', target.assignment.scenario_id).maybeSingle(),
      supabase
        .from('return_demo_peer_reviews')
        .select('ratings, skill_notes, comment, submitted_at')
        .eq('assignment_id', assignmentId)
        .eq('reviewer_id', session.uid)
        .maybeSingle(),
    ]);
    return NextResponse.json({
      reviewee: { name: (reviewee.data?.name as string | null) ?? 'Classmate', scenario_title: (scenario.data?.title as string | null) ?? '' },
      tasks: list.tasks,
      review: mine.data ?? null,
      locked: Boolean(target.existing?.submitted_at) || target.assignment.status === 'completed',
    });
  } catch (err) {
    if (isMissingPeerTable(err as { code?: string })) return migrationNeeded();
    console.error('Fetch peer review failed', err);
    return NextResponse.json({ error: 'Unable to load the review' }, { status: 500 });
  }
}

// PUT /api/student/peer-reviews/:assignmentId  { ratings, skill_notes, comment, submit }
// Saves the student's draft review of a groupmate; `submit` hands it in, which
// locks it and tells the groupmate.
export async function PUT(request: NextRequest, { params }: RouteParams) {
  const session = await readSession();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (session.role !== 'student') return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const { assignmentId } = await params;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  try {
    const supabase = getSupabaseAdmin();
    const target = await loadPeerTarget(supabase, session.uid, assignmentId);
    if (!target) return NextResponse.json({ error: 'Assignment not found' }, { status: 404 });
    const allowed = canPeerReview(target.context);
    if (!allowed.ok) return deniedResponse(allowed.reason);

    const list = await checklist(supabase, target.assignment.scenario_id);
    const review = cleanPeerReview(body, list.steps);
    if (review.submit && Object.keys(review.ratings).length === 0) {
      return NextResponse.json({ error: 'Rate at least one step before submitting.' }, { status: 400 });
    }

    const { data, error } = await supabase
      .from('return_demo_peer_reviews')
      .upsert(
        {
          assignment_id: assignmentId,
          reviewer_id: session.uid,
          ratings: review.ratings,
          skill_notes: review.skill_notes,
          comment: review.comment,
          submitted_at: review.submit ? new Date().toISOString() : null,
        },
        { onConflict: 'assignment_id,reviewer_id' },
      )
      .select('ratings, skill_notes, comment, submitted_at')
      .single();
    if (error) {
      if (isMissingPeerTable(error)) return migrationNeeded();
      throw new Error(error.message);
    }

    if (review.submit) {
      const [me, scenario] = await Promise.all([
        supabase.from('users').select('name').eq('id', session.uid).maybeSingle(),
        supabase.from('scenarios').select('title').eq('id', target.assignment.scenario_id).maybeSingle(),
      ]);
      const reviewer = (me.data?.name as string | null) ?? 'A groupmate';
      const title = (scenario.data?.title as string | null) ?? 'Return Demonstration';
      const { error: notifyError } = await insertNotifications(supabase, {
        user_id: target.assignment.student_id,
        type: 'system',
        title: 'New peer review',
        body: `${reviewer} reviewed your ${title}.`,
        data: { kind: 'peer_review', assignment_id: assignmentId },
      });
      if (notifyError) console.error('Failed to notify the reviewee of a peer review', notifyError);
    }
    return NextResponse.json({ review: data });
  } catch (err) {
    console.error('Save peer review failed', err);
    return NextResponse.json({ error: 'Unable to save the review' }, { status: 500 });
  }
}
