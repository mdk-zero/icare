import { NextResponse } from 'next/server';
import { readSession } from '@/app/lib/auth/session';
import { getSupabaseAdmin } from '@/app/lib/supabase/server';
import { isReturnDemo } from '@/app/lib/scenario-kind';
import { PEER_REVIEW_NEEDS_MIGRATION, isMissingPeerTable } from '@/app/lib/peer-review';
import { teamIdOf } from '@/app/lib/peer-review-server';

interface RouteParams {
  params: Promise<{ id: string }>;
}

// GET /api/student/scenarios/:assignmentId/peers — the groupmates who have the
// same Return Demonstration as the student's own assignment, and where the
// student's review of each stands (migration 101).
export async function GET(_request: Request, { params }: RouteParams) {
  const session = await readSession();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (session.role !== 'student') return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const { id } = await params;

  try {
    const supabase = getSupabaseAdmin();
    const { data: mine } = await supabase
      .from('scenario_assignments')
      .select('id, student_id, scenario_id')
      .eq('id', id)
      .maybeSingle();
    if (!mine || mine.student_id !== session.uid) return NextResponse.json({ error: 'Assignment not found' }, { status: 404 });
    if (!(await isReturnDemo(supabase, mine.scenario_id as string))) {
      return NextResponse.json({ error: 'Peer review is for Return Demonstrations' }, { status: 404 });
    }

    const teamId = await teamIdOf(supabase, session.uid);
    if (!teamId) return NextResponse.json({ peers: [], team_name: null });

    const [team, members] = await Promise.all([
      supabase.from('teams').select('name').eq('id', teamId).maybeSingle(),
      supabase.from('team_members').select('student_id').eq('team_id', teamId).neq('student_id', session.uid),
    ]);
    const mateIds = (members.data ?? []).map((m) => m.student_id as string);
    if (mateIds.length === 0) return NextResponse.json({ peers: [], team_name: team.data?.name ?? null });

    const { data: theirs } = await supabase
      .from('scenario_assignments')
      .select('id, student_id, status')
      .eq('scenario_id', mine.scenario_id)
      .in('student_id', mateIds);
    const assignments = theirs ?? [];
    if (assignments.length === 0) return NextResponse.json({ peers: [], team_name: team.data?.name ?? null });

    const [users, reviews] = await Promise.all([
      supabase.from('users').select('id, name').in('id', assignments.map((a) => a.student_id as string)),
      supabase
        .from('return_demo_peer_reviews')
        .select('assignment_id, submitted_at')
        .eq('reviewer_id', session.uid)
        .in('assignment_id', assignments.map((a) => a.id as string)),
    ]);
    if (reviews.error) {
      if (isMissingPeerTable(reviews.error)) return NextResponse.json({ error: PEER_REVIEW_NEEDS_MIGRATION }, { status: 503 });
      throw new Error(reviews.error.message);
    }
    const names = new Map((users.data ?? []).map((u) => [u.id as string, (u.name as string | null) ?? 'Classmate']));
    const reviewOf = new Map((reviews.data ?? []).map((r) => [r.assignment_id as string, r.submitted_at as string | null]));

    const peers = assignments
      .map((a) => {
        const has = reviewOf.has(a.id as string);
        const submitted = has && reviewOf.get(a.id as string);
        return {
          assignment_id: a.id as string,
          student_id: a.student_id as string,
          name: names.get(a.student_id as string) ?? 'Classmate',
          my_review: (submitted ? 'submitted' : has ? 'draft' : 'none') as 'none' | 'draft' | 'submitted',
          locked: Boolean(submitted) || a.status === 'completed',
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    return NextResponse.json({ peers, team_name: team.data?.name ?? null });
  } catch (err) {
    console.error('Fetch peers failed', err);
    return NextResponse.json({ error: 'Unable to load your group' }, { status: 500 });
  }
}
