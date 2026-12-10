import React, { useMemo, useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Card, PrimaryButton, SkeletonBlock, EmptyState } from '@/components/ui';
import { Radius, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/useTheme';
import { useApiData } from '@/hooks/useApiData';
import { fetchPeerReview, savePeerReview, type PeerRating } from '@/lib/api';
import { TASK_RATING_LABEL } from '@/lib/task-ratings';
import { splitSkillTitle } from '@/lib/return-demos';

const CHOICES: PeerRating[] = ['excellent', 'satisfactory', 'needs_practice', 'not_applicable'];
const NOTE_MAX = 500;
const COMMENT_MAX = 1000;

/**
 * Rate a groupmate's Return Demonstration, step by step, on the instructor's
 * scale (migration 101). Saved as a draft until handed in; once handed in it
 * is locked. It never counts toward a grade.
 */
export default function PeerReviewScreen() {
  const { id } = useLocalSearchParams();
  const peerAssignmentId = id as string;
  const router = useRouter();
  const { Palette, Type } = useTheme();
  const styles = useMemo(() => createStyles(Palette, Type), [Palette, Type]);
  const { data, loading, error } = useApiData(() => fetchPeerReview(peerAssignmentId));

  // What the student has changed; until they change something, the saved review is shown.
  const [edits, setEdits] = useState<{
    ratings?: Record<string, PeerRating>;
    notes?: Record<string, string>;
    comment?: string;
  }>({});
  const [busy, setBusy] = useState<'draft' | 'submit' | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const saved = data?.review ?? null;
  const ratings = edits.ratings ?? saved?.ratings ?? {};
  const notes = edits.notes ?? saved?.skill_notes ?? {};
  const comment = edits.comment ?? saved?.comment ?? '';
  const setRatings = (update: (r: Record<string, PeerRating>) => Record<string, PeerRating>) =>
    setEdits((e) => ({ ...e, ratings: update(e.ratings ?? saved?.ratings ?? {}) }));
  const setNotes = (update: (n: Record<string, string>) => Record<string, string>) =>
    setEdits((e) => ({ ...e, notes: update(e.notes ?? saved?.skill_notes ?? {}) }));
  const setComment = (value: string) => setEdits((e) => ({ ...e, comment: value }));

  if (loading && !data) {
    return (
      <View style={[styles.container, styles.content]}>
        <SkeletonBlock width="60%" height={24} />
        <SkeletonBlock width="100%" height={90} style={{ marginTop: Spacing.md }} />
      </View>
    );
  }
  if (!data) {
    return (
      <View style={styles.errorContainer}>
        <EmptyState icon="alert-circle-outline" message={error ?? 'This review could not be opened.'} />
      </View>
    );
  }

  const locked = data.locked;
  const rated = Object.keys(ratings).length;
  const body = { ratings, skill_notes: notes, comment: comment.trim() || null };

  const save = async (submit: boolean) => {
    setBusy(submit ? 'submit' : 'draft');
    setFailure(null);
    setMessage(null);
    try {
      await savePeerReview(peerAssignmentId, body, submit);
      if (submit) router.back();
      else setMessage('Draft saved.');
    } catch (err) {
      setFailure(err instanceof Error ? err.message : 'Could not save the review.');
    } finally {
      setBusy(null);
      setConfirming(false);
    }
  };

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView style={styles.container} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.title}>Reviewing {data.reviewee.name}</Text>
        <Text style={styles.subtitle}>{data.reviewee.scenario_title}</Text>
        <Text style={styles.help}>
          {locked
            ? 'This review is closed.'
            : 'Rate each step you watched. Skip any you didn’t see. Your name is shown with your review, and it doesn’t count toward their grade.'}
        </Text>

        {data.tasks.map((task, i) => {
          const [skillTitle, skillNo] = splitSkillTitle(task.title);
          return (
            <Card key={task.id} style={styles.skillCard}>
              <Text style={styles.skillNo}>{skillNo ?? `Skill ${i + 1}`}</Text>
              <Text style={styles.skillTitle}>{skillTitle}</Text>
              {task.steps.map((step, j) => (
                <View key={step.id} style={styles.stepBlock}>
                  <Text style={styles.stepText}>{`${j + 1}. ${step.title}`}</Text>
                  <View style={styles.chips}>
                    {CHOICES.map((choice) => {
                      const selected = ratings[step.id] === choice;
                      return (
                        <Pressable
                          key={choice}
                          disabled={locked}
                          onPress={() =>
                            setRatings((r) => {
                              const next = { ...r };
                              if (selected) delete next[step.id];
                              else next[step.id] = choice;
                              return next;
                            })
                          }
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          accessibilityLabel={`${TASK_RATING_LABEL[choice]} for step ${j + 1}`}
                          style={[styles.chip, selected && styles.chipOn]}
                        >
                          <Text style={[styles.chipText, selected && styles.chipTextOn]}>{TASK_RATING_LABEL[choice]}</Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ))}
              <TextInput
                value={notes[task.id] ?? ''}
                onChangeText={(t) => setNotes((n) => ({ ...n, [task.id]: t }))}
                editable={!locked}
                maxLength={NOTE_MAX}
                multiline
                placeholder="A note on this skill (optional)"
                placeholderTextColor={Palette.textMuted}
                style={styles.input}
                accessibilityLabel={`Note on ${skillTitle}`}
              />
            </Card>
          );
        })}

        <Text style={styles.label}>Overall comment (optional)</Text>
        <TextInput
          value={comment}
          onChangeText={setComment}
          editable={!locked}
          maxLength={COMMENT_MAX}
          multiline
          placeholder="What went well? What could they practice?"
          placeholderTextColor={Palette.textMuted}
          style={[styles.input, { minHeight: 90 }]}
          accessibilityLabel="Overall comment"
        />

        {failure ? <Text style={styles.failure}>{failure}</Text> : null}
        {message ? <Text style={styles.saved}>{message}</Text> : null}

        {locked ? null : confirming ? (
          <Card style={styles.confirm}>
            <Text style={styles.stepText}>Submit your review? You can’t change it afterwards.</Text>
            <PrimaryButton title="Yes, submit" onPress={() => save(true)} loading={busy === 'submit'} />
            <PrimaryButton title="Keep editing" variant="outline" onPress={() => setConfirming(false)} />
          </Card>
        ) : (
          <View style={styles.actions}>
            <PrimaryButton title="Save draft" variant="outline" onPress={() => save(false)} loading={busy === 'draft'} />
            <PrimaryButton
              title="Submit"
              onPress={() => (rated > 0 ? setConfirming(true) : setFailure('Rate at least one step before submitting.'))}
            />
          </View>
        )}
        <PrimaryButton title="Back" variant="outline" onPress={() => router.back()} style={{ marginTop: Spacing.md }} />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function createStyles(Palette: ReturnType<typeof useTheme>['Palette'], Type: ReturnType<typeof useTheme>['Type']) {
  return StyleSheet.create({
    container: { flex: 1, backgroundColor: Palette.background },
    content: { padding: Spacing.lg, paddingBottom: 48 },
    errorContainer: { flex: 1, justifyContent: 'center', backgroundColor: Palette.background },
    title: { ...Type.screenTitle, marginBottom: Spacing.xs },
    subtitle: { fontSize: 14, color: Palette.textSecondary, marginBottom: Spacing.sm },
    help: { fontSize: 13, color: Palette.textSecondary, lineHeight: 19, marginBottom: Spacing.lg },
    skillCard: { marginBottom: Spacing.lg, gap: Spacing.sm },
    skillNo: { ...Type.eyebrow },
    skillTitle: { fontSize: 15, fontWeight: '700', color: Palette.ink },
    stepBlock: { gap: 6, paddingTop: Spacing.sm, borderTopWidth: 1, borderTopColor: Palette.borderLight },
    stepText: { fontSize: 13, color: Palette.text, lineHeight: 19 },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
    chip: {
      paddingHorizontal: Spacing.md,
      paddingVertical: 6,
      borderRadius: Radius.pill,
      borderWidth: 1,
      borderColor: Palette.border,
      backgroundColor: Palette.surface,
    },
    chipOn: { backgroundColor: Palette.primary, borderColor: Palette.primary },
    chipText: { fontSize: 12, fontWeight: '600', color: Palette.text },
    chipTextOn: { color: '#fff' },
    input: {
      borderWidth: 1,
      borderColor: Palette.border,
      borderRadius: 10,
      padding: Spacing.md,
      minHeight: 44,
      fontSize: 14,
      color: Palette.text,
      backgroundColor: Palette.surface,
      textAlignVertical: 'top',
    },
    label: { fontSize: 14, fontWeight: '700', color: Palette.ink, marginBottom: Spacing.xs },
    failure: { color: '#dc2626', fontSize: 13, marginTop: Spacing.sm },
    saved: { color: Palette.textSecondary, fontSize: 13, marginTop: Spacing.sm },
    confirm: { marginTop: Spacing.lg, gap: Spacing.sm },
    actions: { marginTop: Spacing.lg, gap: Spacing.sm },
  });
}
