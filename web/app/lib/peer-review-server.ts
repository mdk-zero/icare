import type { SupabaseClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';
import { isReturnDemo } from './scenario-kind';
import { canPeerReview, type PeerReviewContext, type PeerReviewDenied } from './peer-review';

/** One student's group, or null when they are in none (048). */
export async function teamIdOf(supabase: SupabaseClient, studentId: string): Promise<string | null> {
  const { data } = await supabase.from('team_members').select('team_id').eq('student_id', studentId).maybeSingle();
  return (data?.team_id as string | undefined) ?? null;
}

export interface PeerTarget {
  assignment: { id: string; student_id: string; scenario_id: string; status: string };
  context: PeerReviewContext;
  existing: { id: string; submitted_at: string | null } | null;
}

/**
 * Loads what the rules need about the reviewer reviewing this groupmate's
 * assignment. Null when the assignment doesn't exist or isn't a Return
 * Demonstration (Patient Cases have no peer review).
 */
export async function loadPeerTarget(
  supabase: SupabaseClient,
  reviewerId: string,
  assignmentId: string,
): Promise<PeerTarget | null> {
  const { data: assignment } = await supabase
    .from('scenario_assignments')
    .select('id, student_id, scenario_id, status')
    .eq('id', assignmentId)
    .maybeSingle();
  if (!assignment) return null;
  if (!(await isReturnDemo(supabase, assignment.scenario_id as string))) return null;

  const [reviewerTeam, revieweeTeam, mine, existing] = await Promise.all([
    teamIdOf(supabase, reviewerId),
    teamIdOf(supabase, assignment.student_id as string),
    supabase.from('scenario_assignments').select('scenario_id').eq('student_id', reviewerId),
    supabase
      .from('return_demo_peer_reviews')
      .select('id, submitted_at')
      .eq('assignment_id', assignmentId)
      .eq('reviewer_id', reviewerId)
      .maybeSingle(),
  ]);
  if (existing.error) throw Object.assign(new Error(existing.error.message), { code: existing.error.code });

  const found = (existing.data as { id: string; submitted_at: string | null } | null) ?? null;
  return {
    assignment: assignment as PeerTarget['assignment'],
    existing: found,
    context: {
      reviewerId,
      reviewerTeamId: reviewerTeam,
      reviewerScenarioIds: new Set((mine.data ?? []).map((r) => r.scenario_id as string)),
      reviewee: {
        studentId: assignment.student_id as string,
        scenarioId: assignment.scenario_id as string,
        status: assignment.status as string,
        teamId: revieweeTeam,
      },
      existing: found,
    },
  };
}

const DENIED: Record<PeerReviewDenied, { status: number; error: string }> = {
  self: { status: 403, error: 'You can only review your groupmates.' },
  no_team: { status: 403, error: 'Peer review opens once your instructor puts you in a group.' },
  other_team: { status: 403, error: 'You can only review students in your own group.' },
  not_assigned: { status: 403, error: 'You can only review a Return Demonstration you were also assigned.' },
  locked: { status: 409, error: 'This review is closed.' },
};

export function deniedResponse(reason: PeerReviewDenied) {
  const { status, error } = DENIED[reason];
  return NextResponse.json({ error }, { status });
}

/** Whether a review may be read (not written): same group and Return Demonstration; 'locked' still reads. */
export function mayViewPeer(target: PeerTarget): { ok: true } | { ok: false; reason: PeerReviewDenied } {
  const result = canPeerReview({
    ...target.context,
    existing: null,
    reviewee: { ...target.context.reviewee, status: 'pending' },
  });
  return result;
}
