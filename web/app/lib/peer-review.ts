/**
 * Peer review of Return Demonstrations (migration 101): who may review
 * whom, and how a review is cleaned and summed. Type-only imports, so it is
 * safe on the client. Reviews never feed a grade: see the migration.
 */
export type PeerRating = 'excellent' | 'satisfactory' | 'needs_practice' | 'not_applicable';

const RATINGS: readonly PeerRating[] = ['excellent', 'satisfactory', 'needs_practice', 'not_applicable'];

export const NOTE_MAX = 500;
export const COMMENT_MAX = 1000;

export const PEER_REVIEW_NEEDS_MIGRATION = 'Peer review needs database migration 101 applied first.';

/** The table is not there yet: 42P01 from Postgres, PGRST205 from PostgREST. */
export function isMissingPeerTable(error: { code?: string } | null): boolean {
  return !!error && (error.code === '42P01' || error.code === 'PGRST205');
}

export type PeerReviewDenied = 'self' | 'no_team' | 'other_team' | 'not_assigned' | 'locked';

export interface PeerReviewContext {
  reviewerId: string;
  reviewerTeamId: string | null;
  /** The scenarios the reviewer is assigned. */
  reviewerScenarioIds: ReadonlySet<string>;
  reviewee: { studentId: string; scenarioId: string; status: string; teamId: string | null };
  existing: { submitted_at: string | null } | null;
}

/**
 * Whether the reviewer may write (or change) this review. Groupmates with the
 * same Return Demonstration only; closed once handed in, or once the
 * reviewee is graded. 'locked' answers 409; every other reason, 403.
 */
export function canPeerReview(i: PeerReviewContext): { ok: true } | { ok: false; reason: PeerReviewDenied } {
  if (i.reviewerId === i.reviewee.studentId) return { ok: false, reason: 'self' };
  if (!i.reviewerTeamId) return { ok: false, reason: 'no_team' };
  if (i.reviewerTeamId !== i.reviewee.teamId) return { ok: false, reason: 'other_team' };
  if (!i.reviewerScenarioIds.has(i.reviewee.scenarioId)) return { ok: false, reason: 'not_assigned' };
  if (i.existing?.submitted_at || i.reviewee.status === 'completed') return { ok: false, reason: 'locked' };
  return { ok: true };
}

export interface CleanPeerReview {
  ratings: Record<string, PeerRating>;
  skill_notes: Record<string, string>;
  comment: string | null;
  submit: boolean;
}

const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/** A review body kept to this checklist's steps and skills, the scale and the limits. */
export function cleanPeerReview(body: unknown, steps: ReadonlyArray<{ id: string; task_id: string }>): CleanPeerReview {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const stepIds = new Set(steps.map((s) => s.id));
  const taskIds = new Set(steps.map((s) => s.task_id));
  const ratings: Record<string, PeerRating> = {};
  if (b.ratings && typeof b.ratings === 'object') {
    for (const [id, value] of Object.entries(b.ratings as Record<string, unknown>)) {
      if (stepIds.has(id) && RATINGS.includes(value as PeerRating)) ratings[id] = value as PeerRating;
    }
  }
  const skill_notes: Record<string, string> = {};
  if (b.skill_notes && typeof b.skill_notes === 'object') {
    for (const [id, value] of Object.entries(b.skill_notes as Record<string, unknown>)) {
      const note = text(value, NOTE_MAX);
      if (taskIds.has(id) && note) skill_notes[id] = note;
    }
  }
  return { ratings, skill_notes, comment: text(b.comment, COMMENT_MAX) || null, submit: b.submit === true };
}

/** How many reviewers gave each step each rating; drafts are not counted. */
export function summarizePeerFeedback(
  reviews: ReadonlyArray<{ ratings: Record<string, PeerRating>; submitted_at: string | null }>,
): Map<string, Record<PeerRating, number>> {
  const tally = new Map<string, Record<PeerRating, number>>();
  for (const review of reviews) {
    if (!review.submitted_at) continue;
    for (const [stepId, rating] of Object.entries(review.ratings)) {
      const row = tally.get(stepId) ?? { excellent: 0, satisfactory: 0, needs_practice: 0, not_applicable: 0 };
      row[rating] += 1;
      tally.set(stepId, row);
    }
  }
  return tally;
}
