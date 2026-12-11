import { NextResponse } from 'next/server';
import { readSession } from '@/app/lib/auth/session';
import { getSupabaseAdmin } from '@/app/lib/supabase/server';
import { PEER_REVIEW_NEEDS_MIGRATION, isMissingPeerTable, summarizePeerFeedback, type PeerRating } from '@/app/lib/peer-review';

interface RouteParams {
  params: Promise<{ id: string }>;
}

// GET /api/student/scenarios/:assignmentId/peer-feedback — what groupmates
// said about the student's own Return Demonstration. Only submitted reviews:
// a draft is the reviewer's own until they hand it in (migration 101).
export async function GET(_request: Request, { params }: RouteParams) {
  const session = await readSession();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (session.role !== 'student') return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const { id } = await params;

  try {
    const supabase = getSupabaseAdmin();
    const { data: mine } = await supabase.from('scenario_assignments').select('id, student_id').eq('id', id).maybeSingle();
    if (!mine || mine.student_id !== session.uid) return NextResponse.json({ error: 'Assignment not found' }, { status: 404 });

    const { data, error } = await supabase
      .from('return_demo_peer_reviews')
      .select('reviewer_id, ratings, skill_notes, comment, submitted_at')
      .eq('assignment_id', id)
      .not('submitted_at', 'is', null)
      .order('submitted_at', { ascending: false });
    if (error) {
      if (isMissingPeerTable(error)) return NextResponse.json({ error: PEER_REVIEW_NEEDS_MIGRATION }, { status: 503 });
      throw new Error(error.message);
    }
    const rows = (data ?? []) as {
      reviewer_id: string;
      ratings: Record<string, PeerRating>;
      skill_notes: Record<string, string>;
      comment: string | null;
      submitted_at: string;
    }[];
    const { data: users } = rows.length
      ? await supabase.from('users').select('id, name').in('id', [...new Set(rows.map((r) => r.reviewer_id))])
      : { data: [] };
    const names = new Map((users ?? []).map((u) => [u.id as string, (u.name as string | null) ?? 'A groupmate']));

    return NextResponse.json({
      reviews: rows.map((r) => ({
        reviewer_name: names.get(r.reviewer_id) ?? 'A groupmate',
        ratings: r.ratings,
        skill_notes: r.skill_notes,
        comment: r.comment,
        submitted_at: r.submitted_at,
      })),
      tally: Object.fromEntries(summarizePeerFeedback(rows)),
    });
  } catch (err) {
    console.error('Fetch peer feedback failed', err);
    return NextResponse.json({ error: 'Unable to load feedback' }, { status: 500 });
  }
}
