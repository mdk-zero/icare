import React, { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useRouter, useFocusEffect } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { Badge, Card } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/useTheme';
import { useApiData } from '@/hooks/useApiData';
import { fetchPeerFeedback, fetchPeers, type PeerFeedback, type PeerRating, type PeerSummary } from '@/lib/api';
import { TASK_RATING_BADGE, TASK_RATING_LABEL } from '@/lib/task-ratings';
import { splitSkillTitle } from '@/lib/return-demos';

const REVIEW_STATE: Record<PeerSummary['my_review'], { label: string; variant: 'default' | 'warning' | 'success' }> = {
  none: { label: 'Not started', variant: 'default' },
  draft: { label: 'Draft', variant: 'warning' },
  submitted: { label: 'Submitted', variant: 'success' },
};

const RATING_ORDER: PeerRating[] = ['excellent', 'satisfactory', 'needs_practice', 'not_applicable'];

const firstName = (name: string) => name.trim().split(/\s+/)[0] || name;

interface Props {
  /** The student's own assignment. */
  assignmentId: string;
  tasks: { id: string; title: string; steps?: { id: string; title: string }[] }[];
}

/**
 * Peer review on a Return Demonstration (migration 101): rate a groupmate's
 * checklist, and read what groupmates said about your own. For students only;
 * it never counts toward a grade and the instructor does not see it. Hidden
 * when the server has no peer review yet.
 */
export function PeerReviewSection({ assignmentId, tasks }: Props) {
  const router = useRouter();
  const { Palette } = useTheme();
  const styles = useMemo(() => createStyles(Palette), [Palette]);
  const peers = useApiData(() => fetchPeers(assignmentId));
  const feedback = useApiData(() => fetchPeerFeedback(assignmentId));
  const [open, setOpen] = useState<string | null>(null);
  const reloadPeers = peers.reload;
  const reloadFeedback = feedback.reload;

  // Coming back from a review, or a groupmate handing one in, shows when this opens again.
  useFocusEffect(
    React.useCallback(() => {
      reloadPeers();
      reloadFeedback();
    }, [reloadPeers, reloadFeedback]),
  );

  // Not available (migration 101 not applied yet, or an older server): nothing to show.
  if (peers.error && !peers.data) return null;
  if (peers.loading && !peers.data) return null;

  const group = peers.data;
  const reviews: PeerFeedback['reviews'] = feedback.data?.reviews ?? [];
  const tally = feedback.data?.tally ?? {};

  return (
    <View style={styles.wrap}>
      <Text style={styles.heading}>Peer review</Text>
      <Card style={styles.card}>
        {!group || !group.team_name ? (
          <Text style={styles.muted}>Peer review opens once your instructor puts you in a group.</Text>
        ) : group.peers.length === 0 ? (
          <Text style={styles.muted}>No one in {group.team_name} has this Return Demonstration yet.</Text>
        ) : (
          group.peers.map((peer) => {
            const state = REVIEW_STATE[peer.my_review];
            const canOpen = !(peer.locked && peer.my_review === 'none');
            return (
              <View key={peer.assignment_id} style={styles.peerRow}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.peerName}>{peer.name}</Text>
                  <Badge label={peer.locked && peer.my_review === 'none' ? 'Closed' : state.label} variant={state.variant} size="sm" />
                </View>
                {canOpen ? (
                  <Pressable
                    onPress={() => router.push(`/retdem/peer/${peer.assignment_id}`)}
                    accessibilityRole="button"
                    accessibilityLabel={`${peer.my_review === 'submitted' ? 'View your review of' : 'Review'} ${peer.name}`}
                    style={({ pressed }) => [styles.reviewButton, pressed && { opacity: 0.7 }]}
                  >
                    <Text style={styles.reviewButtonText}>
                      {peer.my_review === 'submitted' ? 'View' : `Review ${firstName(peer.name)}`}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })
        )}
      </Card>

      {reviews.length > 0 ? (
        <>
          <Text style={styles.heading}>Feedback from your group</Text>
          <Card style={styles.card}>
            {tasks.map((task) => {
              const [skillTitle] = splitSkillTitle(task.title);
              const counted = (task.steps ?? []).filter((s) => tally[s.id]);
              if (counted.length === 0) return null;
              return (
                <View key={task.id} style={styles.tallyBlock}>
                  <Text style={styles.skillTitle}>{skillTitle}</Text>
                  {counted.map((step, j) => (
                    <View key={step.id} style={styles.tallyRow}>
                      <Text style={styles.stepText}>{`${j + 1}. ${step.title}`}</Text>
                      <View style={styles.chips}>
                        {RATING_ORDER.filter((r) => tally[step.id][r] > 0).map((r) => (
                          <Badge key={r} label={`${tally[step.id][r]} ${TASK_RATING_LABEL[r]}`} variant={TASK_RATING_BADGE[r]} size="sm" />
                        ))}
                      </View>
                    </View>
                  ))}
                </View>
              );
            })}
            {reviews.map((review) => {
              const key = `${review.reviewer_name}-${review.submitted_at}`;
              const expanded = open === key;
              const notes = Object.entries(review.skill_notes);
              return (
                <View key={key} style={styles.reviewBlock}>
                  <Pressable
                    onPress={() => setOpen(expanded ? null : key)}
                    accessibilityRole="button"
                    accessibilityState={{ expanded }}
                    style={styles.reviewHeader}
                  >
                    <Ionicons name="chatbubble-outline" size={16} color={Palette.primary} />
                    <Text style={styles.reviewer}>{review.reviewer_name}</Text>
                    <Text style={styles.date}>
                      {new Date(review.submitted_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
                    </Text>
                    <Ionicons name={expanded ? 'chevron-up' : 'chevron-down'} size={16} color={Palette.textMuted} />
                  </Pressable>
                  {expanded ? (
                    <View style={styles.reviewBody}>
                      {review.comment ? <Text style={styles.comment}>{review.comment}</Text> : null}
                      {notes.map(([taskId, note]) => {
                        const task = tasks.find((t) => t.id === taskId);
                        return (
                          <Text key={taskId} style={styles.note}>
                            <Text style={styles.noteSkill}>{task ? `${splitSkillTitle(task.title)[0]}: ` : ''}</Text>
                            {note}
                          </Text>
                        );
                      })}
                      {!review.comment && notes.length === 0 ? <Text style={styles.muted}>Ratings only.</Text> : null}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </Card>
        </>
      ) : null}

      <Text style={styles.footnote}>Peer reviews don&apos;t count toward your grade, and your instructor doesn&apos;t see them.</Text>
    </View>
  );
}

function createStyles(Palette: ReturnType<typeof useTheme>['Palette']) {
  return StyleSheet.create({
    wrap: { marginBottom: Spacing.lg },
    heading: { fontSize: 16, fontWeight: '700', color: Palette.ink, marginBottom: Spacing.sm, marginTop: Spacing.sm },
    card: { gap: Spacing.sm, marginBottom: Spacing.sm },
    muted: { fontSize: 13, color: Palette.textSecondary, lineHeight: 19 },
    peerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: Spacing.sm,
      paddingVertical: Spacing.xs,
    },
    peerName: { fontSize: 14, fontWeight: '700', color: Palette.ink, marginBottom: 4 },
    reviewButton: {
      paddingHorizontal: Spacing.md,
      paddingVertical: Spacing.sm,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: Palette.primary,
    },
    reviewButtonText: { fontSize: 13, fontWeight: '700', color: Palette.primary },
    tallyBlock: { gap: Spacing.xs, paddingBottom: Spacing.sm, borderBottomWidth: 1, borderBottomColor: Palette.borderLight },
    skillTitle: { fontSize: 14, fontWeight: '700', color: Palette.ink },
    tallyRow: { gap: 4, paddingVertical: 2 },
    stepText: { fontSize: 12, color: Palette.text, lineHeight: 17 },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
    reviewBlock: { borderTopWidth: 1, borderTopColor: Palette.borderLight, paddingTop: Spacing.sm },
    reviewHeader: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm },
    reviewer: { flex: 1, fontSize: 14, fontWeight: '700', color: Palette.ink },
    date: { fontSize: 12, color: Palette.textMuted },
    reviewBody: { marginTop: Spacing.sm, gap: Spacing.xs },
    comment: { fontSize: 13, color: Palette.text, lineHeight: 19 },
    note: { fontSize: 12, color: Palette.textSecondary, lineHeight: 17 },
    noteSkill: { fontWeight: '700', color: Palette.text },
    footnote: { fontSize: 12, color: Palette.textMuted, lineHeight: 17 },
  });
}
