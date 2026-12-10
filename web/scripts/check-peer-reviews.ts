/**
 * Behavioural checks for peer review of Return Demonstrations (migration 101).
 *
 *   npm run check:peer-reviews
 *
 * Exits non-zero if any expectation fails.
 */
import {
  canPeerReview,
  cleanPeerReview,
  isMissingPeerTable,
  summarizePeerFeedback,
  type PeerReviewContext,
} from '../app/lib/peer-review';

let failures = 0;
function check(label: string, ok: boolean, detail = '') {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}
const eq = (label: string, got: unknown, want: unknown) =>
  check(label, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}`);

const base: PeerReviewContext = {
  reviewerId: 'me',
  reviewerTeamId: 't1',
  reviewerScenarioIds: new Set(['s1']),
  reviewee: { studentId: 'you', scenarioId: 's1', status: 'pending', teamId: 't1' },
  existing: null,
};
const reason = (over: Partial<PeerReviewContext>) => {
  const r = canPeerReview({ ...base, ...over });
  return r.ok ? 'ok' : r.reason;
};

console.log('canPeerReview');
eq('groupmates with the same Return Demonstration may review', reason({}), 'ok');
eq('not yourself', reason({ reviewee: { ...base.reviewee, studentId: 'me' } }), 'self');
eq('no group, no review', reason({ reviewerTeamId: null }), 'no_team');
eq('another group is refused (also a student who left the group)', reason({ reviewee: { ...base.reviewee, teamId: 't2' } }), 'other_team');
eq('a groupmate with a different Return Demonstration is refused', reason({ reviewerScenarioIds: new Set(['s2']) }), 'not_assigned');
eq('a submitted review is locked', reason({ existing: { submitted_at: '2026-12-10T00:00:00Z' } }), 'locked');
eq('a draft can still be edited', reason({ existing: { submitted_at: null } }), 'ok');
eq('closed once the reviewee is graded', reason({ reviewee: { ...base.reviewee, status: 'completed' } }), 'locked');

console.log('cleanPeerReview');
const steps = [
  { id: 'a', task_id: 't-1' },
  { id: 'b', task_id: 't-1' },
];
const cleaned = cleanPeerReview(
  {
    ratings: { a: 'excellent', b: 'not_applicable', forged: 'excellent', c: 'very_good' },
    skill_notes: { 't-1': 'x'.repeat(501), 't-9': 'unknown skill' },
    comment: '   ',
    submit: true,
  },
  steps,
);
eq('unknown steps and off-scale ratings are dropped, N/A kept', cleaned.ratings, { a: 'excellent', b: 'not_applicable' });
eq('a long note is cut to 500, a note on an unknown skill dropped', Object.keys(cleaned.skill_notes), ['t-1']);
eq('the note length', cleaned.skill_notes['t-1'].length, 500);
eq('a blank comment becomes null', cleaned.comment, null);
eq('submit is read', cleaned.submit, true);
eq('junk bodies give an empty review', cleanPeerReview('nope', steps), { ratings: {}, skill_notes: {}, comment: null, submit: false });

console.log('summarizePeerFeedback');
const tally = summarizePeerFeedback([
  { ratings: { a: 'excellent' }, submitted_at: '2026-12-10T00:00:00Z' },
  { ratings: { a: 'needs_practice' }, submitted_at: '2026-12-10T01:00:00Z' },
  { ratings: { a: 'excellent' }, submitted_at: null },
]);
eq('only submitted reviews are counted', tally.get('a'), { excellent: 1, satisfactory: 0, needs_practice: 1, not_applicable: 0 });

console.log('isMissingPeerTable');
check('42P01 and PGRST205 are a missing table', isMissingPeerTable({ code: '42P01' }) && isMissingPeerTable({ code: 'PGRST205' }));
check('other errors are not', !isMissingPeerTable({ code: '23505' }) && !isMissingPeerTable(null));

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll checks passed');
