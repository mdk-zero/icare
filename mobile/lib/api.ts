/**
 * iCARE++ mobile API layer (Phase 5.1/5.2): typed fetchers against the web
 * app's API routes, replacing the original mock dataset. Reads go through
 * the offline cache; clinical writes (vitals, EHR) fall back to the outbox
 * when the network is unreachable.
 */

import {
  api,
  apiUpload,
  appendFile,
  cachedGet,
  CachedResult,
  clearCache,
  clearToken,
  enqueueWrite,
  forgetCached,
  isNetworkError,
  duringTokenSwap,
  replaceToken,
  setToken,
} from './client';
import { Platform } from 'react-native';
import type { AnomalyReason } from './vitals-rules';
import type { ChecklistRating } from './task-ratings';
import type { FormRow, ReturnDemoForm } from './return-demo-forms';

// ---------------------------------------------------------------
// Auth (5.1)
// ---------------------------------------------------------------

export interface User {
  id: string;
  email: string;
  name: string;
  role: 'student' | 'faculty' | 'admin' | 'super_admin';
  /** 'program_chair' marks a Program Chair, who has a Dean's access (080); null for a Dean. */
  admin_title?: 'program_chair' | null;
  /** Null when unrecorded — faculty/admin set it on the roster (migration 032). */
  sex?: 'male' | 'female' | null;
  picture_url?: string | null;
  has_password?: boolean;
  force_password_change?: boolean;
  /** Section name from `/api/auth/session`; null when unassigned. */
  section?: string | null;
}

export async function login(email: string, password: string, rememberMe: boolean = true): Promise<User> {
  const result = await api<{ user: User; sessionToken: string }>('/api/auth/login', {
    method: 'POST',
    // The student web app says so: the server lets students only, and only
    // while an Admin has it turned on (web/app/lib/student-web.ts).
    body: Platform.OS === 'web'
      ? { email, password, client: 'student-web', remember: rememberMe }
      : { email, password },
    auth: false,
  });
  // Cached GETs are keyed by path only, not by user — drop any reads left
  // over from a previous account on this device before adopting this one.
  await clearCache();
  await setToken(result.sessionToken, rememberMe);
  return result.user;
}

export async function logout(): Promise<void> {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch {
    // best effort; the bearer token is what actually matters
  }
  await clearToken();
  await clearCache();
}

/** Validates the stored token against the server. null = not signed in. */
export async function fetchSession(): Promise<User | null> {
  const result = await api<{ user: User | null }>('/api/auth/session');
  return result.user;
}

// ---------------------------------------------------------------
// Forgot password (email OTP, shared with the web app's flow)
// ---------------------------------------------------------------

/** Sends a reset-code email. Always resolves — server hides whether the account exists. */
export async function requestPasswordReset(email: string): Promise<{ message: string }> {
  return api('/api/auth/forgot-password/request', {
    method: 'POST',
    body: { email },
    auth: false,
  });
}

/** Verifies a 6-digit code without consuming it — the code stays valid for the reset step. */
export async function checkPasswordResetCode(email: string, otp: string): Promise<{ message: string }> {
  return api('/api/auth/forgot-password/check-code', {
    method: 'POST',
    body: { email, otp },
    auth: false,
  });
}

/**
 * Consumes the code and sets the new password. The reset signs out every
 * session; when this device is signed in to the same account, the server
 * sends a fresh token back so it stays signed in.
 */
export async function resetPassword(
  email: string,
  otp: string,
  newPassword: string,
): Promise<{ message: string }> {
  return duringTokenSwap(async () => {
    const result = await api<{ message: string; sessionToken?: string }>(
      '/api/auth/forgot-password/verify',
      { method: 'POST', body: { email, otp, newPassword } },
    );
    if (result.sessionToken) await replaceToken(result.sessionToken);
    return { message: result.message };
  });
}

// ---------------------------------------------------------------
// Patients
// ---------------------------------------------------------------

export interface Patient {
  id: string;
  name: string;
  age: number | null;
  gender: string | null;
  room_number: string | null;
  diagnosis: string | null;
  admission_date: string | null;
  medical_history: string | null;
  vital_signs: Record<string, unknown>;
  mimic_id: string;
}

export async function fetchPatients(): Promise<CachedResult<Patient[]>> {
  const result = await cachedGet<{ patients: Patient[] }>('/api/patients');
  return { ...result, data: result.data.patients ?? [] };
}

// ---------------------------------------------------------------
// Ward ("Clinic" tab: the admin's floor plan, its beds, and my assignments)
// ---------------------------------------------------------------

/** A room as the admin placed it. plan_* are null when it is not on the plan. */
export interface WardRoom {
  id: string;
  name: string;
  room_number: string;
  capacity: number;
  status: 'active' | 'inactive' | 'maintenance';
  plan_x: number | null;
  plan_y: number | null;
  plan_w: number | null;
  plan_h: number | null;
  /** The wall the Dean put the door in; null reads as the bottom wall (and before migration 062). */
  plan_door?: DoorSide | null;
  /** Admitted patients in the room — what `capacity` gates. */
  occupied: number;
  /** True when one of this student's scenario patients is in this room. */
  has_assignment: boolean;
}

export type DoorSide = 'n' | 'e' | 's' | 'w';

export type WardFixtureKind =
  | 'corridor'
  | 'nurse_station'
  | 'stairs'
  | 'elevator'
  | 'restroom'
  | 'storage'
  | 'label';

/** Anything on the floor plan that is not a room: corridors, the nurse station… */
export interface WardFixture {
  id: string;
  kind: WardFixtureKind;
  label: string;
  plan_x: number;
  plan_y: number;
  plan_w: number;
  plan_h: number;
}

export interface WardVitals {
  recorded_at: string;
  heart_rate: number | null;
  bp_systolic: number | null;
  bp_diastolic: number | null;
  temperature_c: number | null;
  respiratory_rate: number | null;
  oxygen_saturation: number | null;
  is_anomaly: boolean;
  anomaly_reasons: AnomalyReason[];
}

export interface WardPatient {
  id: string;
  name: string;
  age: number | null;
  gender: string | null;
  room_id: string | null;
  room_number: string | null;
  /** Only an assigned patient shows its scenario brief and checklist. */
  is_assigned: boolean;
  /** Withheld by the server for patients this student is not assigned to. */
  diagnosis?: string | null;
  latest_vitals?: WardVitals | null;
}

export interface WardAssignment {
  id: string;
  scenario_id: string;
  scenario_title: string;
  description: string | null;
  category: string | null;
  learning_objectives: string[] | null;
  patient_id: string | null;
  assigned_at: string;
  deadline: string | null;
  status: ScenarioAssignment['status'];
  required: boolean;
  score: number | null;
  submitted_at: string | null;
  completed_at: string | null;
  tasks_done: number;
  tasks_total: number;
  /** When the student pressed Start (null: not yet); absent before migration 063. */
  started_at?: string | null;
  /** The patient written into the case, its room and time limit (098); absent from older servers. */
  patient_name?: string | null;
  room?: ActivityRoom | null;
  time_limit_minutes?: number | null;
}

/** Something the student has in a room (098): a patient case or a Return Demonstration. */
export interface RoomActivity {
  id: string;
  room_id: string;
  kind: 'patient_case' | 'return_demo';
  scenario_title: string;
  patient_name: string | null;
  deadline: string | null;
  status: ScenarioAssignment['status'];
  time_limit_minutes: number | null;
  started_at?: string | null;
  /** When it was handed in; absent from older servers. */
  submitted_at?: string | null;
}

export interface WardResult {
  rooms: WardRoom[];
  fixtures: WardFixture[];
  /** Empty from 098: the patient census is hidden. */
  patients: WardPatient[];
  assignments: WardAssignment[];
  activities: RoomActivity[];
}

/** The whole Clinic tab in one cached read — plan, beds and assignments. */
export async function fetchWard(): Promise<CachedResult<WardResult>> {
  const result = await cachedGet<WardResult>('/api/student/ward');
  return {
    ...result,
    data: {
      rooms: result.data.rooms ?? [],
      // Absent from an older server or a cached read from before it.
      fixtures: result.data.fixtures ?? [],
      patients: result.data.patients ?? [],
      assignments: result.data.assignments ?? [],
      activities: result.data.activities ?? [],
    },
  };
}

// ---------------------------------------------------------------
// Quizzes (5.2: list/take)
// ---------------------------------------------------------------

export interface StudentAssessment {
  id: string;
  title: string;
  description: string;
  category: string;
  /** The instructor who made the quiz. */
  author_name?: string | null;
  time_limit_seconds: number | null;
  question_count: number;
  assignment: {
    id: string;
    status: 'pending' | 'in_progress' | 'completed' | 'overdue';
    deadline: string | null;
    required: boolean;
  } | null;
  /** The quiz's grade: the average of the graded tries. */
  grade: number | null;
  /** An essay on a graded try waits for the instructor; the grade counts it 0 until then. */
  awaiting_grading?: boolean;
  attempt_count: number;
  last_submitted_at: string | null;
  /** Tries allowed; null is unlimited. */
  max_attempts: number | null;
  /** Attempts that have run their course — submitted or expired. */
  attempts_used: number;
  /** null when unlimited; 0 means the graded tries are used up. */
  attempts_remaining: number | null;
  /** Graded tries used up, and there are wrong answers for an ungraded review quiz. */
  practice_available?: boolean;
  /** How many questions that review quiz holds: the ones last answered wrong. */
  review_question_count?: number;
  /** Review quizzes finished; they never change the grade. */
  practice_count?: number;
  last_practice_score?: number | null;
}

export async function fetchAssessments(): Promise<CachedResult<StudentAssessment[]>> {
  const result = await cachedGet<{ assessments: StudentAssessment[] }>('/api/student/assessments');
  return { ...result, data: result.data.assessments ?? [] };
}

export interface Flashcard {
  id: string;
  question: string;
  answer: string;
  explanation: string | null;
}

/**
 * A finished quiz's questions as study cards (question → right answer). The
 * server only opens them after a submitted attempt. Cached, so a student can
 * keep studying offline.
 */
export async function fetchFlashcards(
  assessmentId: string,
): Promise<CachedResult<{ title: string; cards: Flashcard[] }>> {
  return cachedGet<{ title: string; cards: Flashcard[] }>(`/api/student/assessments/${assessmentId}/flashcards`);
}

export interface AttemptQuestion {
  id: string;
  position: number;
  content: string;
  /** The choices; empty for identification and essays, where the student types the answer. */
  options: string[];
  question_type?: string;
  /** What an essay is worth, graded by the instructor. */
  points?: number;
}

export interface StartedAttempt {
  attempt: { id: string; started_at: string };
  assessment: { id: string; title: string; time_limit_seconds: number | null };
  questions: AttemptQuestion[];
  /** True when an unfinished attempt was handed back rather than a new one dealt. */
  resumed?: boolean;
  attempt_number?: number;
  max_attempts?: number | null;
  attempts_remaining?: number | null;
  /** The last attempt was left open past its time limit and was closed; this one is new. */
  previous_expired?: boolean;
  /** An ungraded review quiz past the attempt limit; numbered on its own. */
  practice?: boolean;
  practice_number?: number;
}

export async function startAttempt(assessmentId: string): Promise<StartedAttempt> {
  return api<StartedAttempt>(`/api/student/assessments/${assessmentId}/attempts`, {
    method: 'POST',
  });
}

export interface AttemptResult {
  score: number;
  correct: number;
  total: number;
  time_taken_seconds: number;
  /** Submitted after the time limit: still graded and counted, but flagged to faculty. */
  late?: boolean;
  /** Saved as practice: it steers the next paper but leaves the grade alone. */
  practice?: boolean;
  /** For practice: the graded score it left alone (null if no graded try was scored). */
  graded_score?: number | null;
  /** An essay waits for the instructor's grade; the score counts it 0 until then. */
  awaiting_grading?: boolean;
  results: {
    question_id: string;
    selected_index: number | null;
    correct_index: number;
    is_correct: boolean;
    explanation: string;
    /** Identification only: what the student typed, and the answer it was checked against. */
    answer_text?: string | null;
    accepted_answer?: string | null;
    /** An essay: what it is worth, and its points once graded (0 at once when left blank). */
    essay?: boolean;
    max_points?: number;
    points_awarded?: number | null;
    /** An essay graded by the AI: its note to the student. */
    feedback?: string;
  }[];
}

export async function submitAttempt(
  attemptId: string,
  answers: {
    question_id: string;
    selected_index: number | null;
    answer_text?: string | null;
    time_spent_seconds?: number;
  }[],
): Promise<AttemptResult> {
  return api<AttemptResult>(`/api/student/attempts/${attemptId}/submit`, {
    method: 'POST',
    body: { answers },
  });
}

// ---------------------------------------------------------------
// Scenario assignments ("Tasks" tab)
// ---------------------------------------------------------------

export interface ScenarioAssignment {
  id: string;
  scenario_id: string;
  scenario_title: string;
  patient_id: string | null;
  assigned_at: string;
  deadline: string | null;
  status: 'pending' | 'in_progress' | 'completed' | 'overdue';
  required: boolean;
  score: number | null;
  completed_at: string | null;
  time_taken: number | null;
  /** The student's team, when faculty have put them in one. */
  team_name?: string | null;
  /** When the student pressed Start (null: not yet); absent before migration 063. */
  started_at?: string | null;
  /** When the student handed it in (null: not yet); absent from older servers. See `isAwaitingGrade`. */
  submitted_at?: string | null;
  /** A Patient Case, or a Return Demonstration (skill checklists, no patient); absent from older servers. */
  kind?: 'patient_case' | 'return_demo';
  /** Where it is performed (098); null for none, absent from older servers. */
  room?: ActivityRoom | null;
  /** Minutes from Start (098); null for none. */
  time_limit_minutes?: number | null;
  /** The patient the instructor wrote into the case (098). */
  patient_name?: string | null;
}

/** The room an activity is performed in (098). */
export interface ActivityRoom {
  id: string;
  name: string;
  room_number: string | null;
}

/** "Skills Lab · Room 101". */
export function roomLabel(room: ActivityRoom): string {
  return room.room_number ? `${room.name} · Room ${room.room_number}` : room.name;
}

/** The patient an instructor writes into a patient case (098): who they are and their state. */
export interface CasePatient {
  patient?: { name: string; age: number | null; sex: string };
  chief_complaint: string;
  vitals: {
    heart_rate: number | null;
    blood_pressure: string;
    temperature: number | null;
    respiratory_rate: number | null;
    oxygen_saturation: number | null;
  };
  medical_history: string;
  physical_exam: string;
  diagnosis: string;
  treatment_plan: string;
}

/** A Return Demonstration opens its own screen, not the ward. */
export function isReturnDemo(assignment: Pick<ScenarioAssignment, 'kind'>): boolean {
  return assignment.kind === 'return_demo';
}

export async function fetchScenarioAssignments(): Promise<CachedResult<ScenarioAssignment[]>> {
  const result = await cachedGet<{ assignments: ScenarioAssignment[] }>('/api/student/scenarios');
  return { ...result, data: result.data.assignments ?? [] };
}

export interface Scenario {
  id: string;
  title: string;
  description: string;
  category: string;
  patient_id: string | null;
  patient_case: Record<string, unknown>;
  learning_objectives: string[];
  created_at: string;
}

export async function fetchScenario(id: string): Promise<CachedResult<Scenario>> {
  const result = await cachedGet<{ scenario: Scenario }>(`/api/scenarios/${id}`);
  return { ...result, data: result.data.scenario };
}

export interface ScenarioTask {
  id: string;
  title: string;
  description: string;
  category: 'assessment' | 'intervention' | 'medication' | 'communication' | 'documentation';
  points: number;
  verification: 'system' | 'faculty';
  system_trigger: 'vitals' | 'charting' | null;
  sort_order: number;
  is_completed: boolean;
  completed_via: 'system' | 'faculty' | null;
  completed_at: string | null;
  /** Instructor's verbal rating and note — sent only once the scenario is finalized. */
  rating?: ChecklistRating | null;
  remarks?: string | null;
  /** The share of this task's points earned (0–100), sent with the rating. */
  percent?: number | null;
  /** The skill's checklist steps, each with its rating once the task's grade is released. */
  steps?: { id: string; title: string; rating: ChecklistRating | null }[];
}

export interface ScenarioTasksResult {
  tasks: ScenarioTask[];
  /** The patient written into the case (098); null for a Return Demonstration or an empty case. */
  patient_case?: CasePatient | null;
  assignment: {
    id: string;
    status: ScenarioAssignment['status'];
    submitted_at: string | null;
    completed_at: string | null;
    score: number | null;
    time_taken: number | null;
    /**
     * When the student started the case (null: not yet). Absent while the
     * server's database has no clock (before migration 063).
     */
    started_at?: string | null;
    /** Minutes from Start (098); null for none, absent from older servers. */
    time_limit_minutes?: number | null;
    room?: ActivityRoom | null;
  };
}

/** Tasks for a scenario plus their completion state on this student's assignment. */
export async function fetchScenarioTasks(
  assignmentId: string,
): Promise<CachedResult<ScenarioTasksResult>> {
  return cachedGet<ScenarioTasksResult>(`/api/student/scenarios/${assignmentId}/tasks`);
}

/** A form on a Return Demonstration (094), with what the student has entered on it. */
export type FilledForm = ReturnDemoForm & {
  rows: FormRow[];
  /** When it was handed in; null while it is still a draft. */
  submitted_at: string | null;
  updated_at: string | null;
};

/** The forms on the student's Return Demonstration; `locked` once the instructor has graded it. */
export async function fetchReturnDemoForms(assignmentId: string): Promise<CachedResult<{ forms: FilledForm[]; locked: boolean }>> {
  return cachedGet<{ forms: FilledForm[]; locked: boolean }>(`/api/student/scenarios/${assignmentId}/forms`);
}

/** Saves one form's rows; `submit` hands it in. Not queued offline: it needs an answer. */
export async function saveReturnDemoForm(
  assignmentId: string,
  formKey: string,
  rows: FormRow[],
  submit: boolean,
): Promise<FilledForm> {
  const result = await api<{ form: FilledForm }>(`/api/student/scenarios/${assignmentId}/forms`, {
    method: 'POST',
    body: { form_key: formKey, rows, submit },
  });
  return result.form;
}

/** A rating a groupmate gives a step (migration 101); the same scale as the instructor's. */
export type PeerRating = 'excellent' | 'satisfactory' | 'needs_practice' | 'not_applicable';

export interface PeerSummary {
  assignment_id: string;
  student_id: string;
  name: string;
  my_review: 'none' | 'draft' | 'submitted';
  locked: boolean;
}

/** The groupmates who have the same Return Demonstration as the student's own assignment. */
export async function fetchPeers(assignmentId: string): Promise<CachedResult<{ peers: PeerSummary[]; team_name: string | null }>> {
  return cachedGet<{ peers: PeerSummary[]; team_name: string | null }>(`/api/student/scenarios/${assignmentId}/peers`);
}

export interface PeerReviewBody {
  ratings: Record<string, PeerRating>;
  skill_notes: Record<string, string>;
  comment: string | null;
}

export interface PeerReviewSheet {
  reviewee: { name: string; scenario_title: string };
  tasks: { id: string; title: string; description: string | null; steps: { id: string; title: string }[] }[];
  review: (PeerReviewBody & { submitted_at: string | null }) | null;
  locked: boolean;
}

/** A groupmate's checklist with the student's own review of it. */
export async function fetchPeerReview(peerAssignmentId: string): Promise<CachedResult<PeerReviewSheet>> {
  return cachedGet<PeerReviewSheet>(`/api/student/peer-reviews/${peerAssignmentId}`);
}

/** Saves a draft review of a groupmate; `submit` hands it in and locks it. Not queued offline: it needs an answer. */
export async function savePeerReview(peerAssignmentId: string, body: PeerReviewBody, submit: boolean): Promise<void> {
  await api<{ review: unknown }>(`/api/student/peer-reviews/${peerAssignmentId}`, {
    method: 'PUT',
    body: { ...body, submit },
  });
}

export interface PeerFeedback {
  reviews: {
    reviewer_name: string;
    ratings: Record<string, PeerRating>;
    skill_notes: Record<string, string>;
    comment: string | null;
    submitted_at: string;
  }[];
  tally: Record<string, Record<PeerRating, number>>;
}

/** What groupmates said about the student's own Return Demonstration. */
export async function fetchPeerFeedback(assignmentId: string): Promise<CachedResult<PeerFeedback>> {
  return cachedGet<PeerFeedback>(`/api/student/scenarios/${assignmentId}/peer-feedback`);
}

/**
 * The student is ready: start the patient case's clock. It runs until the
 * instructor grades the last task; starting again keeps the first start.
 */
export async function startScenarioAssignment(
  assignmentId: string,
): Promise<{ started_at: string | null; timing: boolean }> {
  return api<{ started_at: string | null; timing: boolean }>(
    `/api/student/scenarios/${assignmentId}/start`,
    { method: 'POST' },
  );
}

/**
 * Hand the assignment in for faculty review. Faculty rate each task and
 * finalize the score.
 */
export async function submitScenarioAssignment(
  assignmentId: string,
  timeTakenSeconds: number,
): Promise<ScenarioAssignment> {
  const result = await api<{ assignment: ScenarioAssignment }>(
    `/api/student/scenarios/${assignmentId}/submit`,
    { method: 'POST', body: { time_taken: timeTakenSeconds } },
  );
  return result.assignment;
}

// ---------------------------------------------------------------
// AI study tips (LLM, one per skill that needs improvement; shown in the Library)
// ---------------------------------------------------------------

export interface AiTip {
  title: string;
  tip: string;
  /** The Taylor's skill this tip is about, or "overall" for the tip on their whole standing. */
  skill_id?: string;
}

export interface AiTipsResult {
  tips: AiTip[];
  generated_at: string | null;
  /** True when generation failed and the server fell back to older tips. */
  stale?: boolean;
  /** True when the student hasn't allowed AI features, so there are no tips. */
  ai_off?: boolean;
}

/**
 * Tips are generated server-side and cached there against the student's
 * "Needs improvement" list, so calling this on every mount costs a row read,
 * not an LLM call, until the list actually changes.
 */
export async function fetchAiTips(): Promise<CachedResult<AiTipsResult>> {
  const result = await cachedGet<AiTipsResult>('/api/student/tips');
  return { ...result, data: { ...result.data, tips: result.data.tips ?? [] } };
}

export interface AiConsentState {
  /** null: the student hasn't answered yet. */
  consent: boolean | null;
  /** False when the server can't read or save the answer, so the app shouldn't ask. */
  available: boolean;
}

/** Read fresh every time: an old answer from the offline copy must not decide this. */
export async function fetchAiConsent(): Promise<AiConsentState> {
  return api<AiConsentState>('/api/student/ai-consent');
}

/** A no also deletes the tips and feedback saved for the student, including the offline copy. */
export async function saveAiConsent(consent: boolean): Promise<AiConsentState> {
  const saved = await api<AiConsentState>('/api/student/ai-consent', { method: 'POST', body: { consent } });
  if (!consent) await forgetCached('/api/student/tips');
  return saved;
}

// ---------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------

export interface AppNotification {
  id: string;
  type:
    | 'assignment_created'
    | 'deadline_reminder'
    | 'at_risk_flag'
    | 'vitals_anomaly'
    | 'performance_validated'
    | 'assistance_request'
    | 'system';
  title: string;
  body: string;
  data: Record<string, unknown>;
  read_at: string | null;
  created_at: string;
}

export async function fetchNotifications(): Promise<
  CachedResult<{ notifications: AppNotification[]; unread: number }>
> {
  return cachedGet<{ notifications: AppNotification[]; unread: number }>('/api/notifications');
}

export async function markNotificationRead(id: string): Promise<void> {
  await api('/api/notifications', { method: 'PATCH', body: { id } });
}

export async function markAllNotificationsRead(): Promise<void> {
  await api('/api/notifications', { method: 'PATCH', body: { all: true } });
}

// ---------------------------------------------------------------
// Skills that need improvement (the top of the Library)
// ---------------------------------------------------------------

export interface SkillEvidence {
  kind: 'quiz' | 'patient_case' | 'return_demo';
  /** The quiz's, Patient Case's or Return Demonstration's title. */
  title: string;
  at: string;
  weak: boolean;
  /** Quiz only: the percent on this skill's questions. */
  score: number | null;
  correct: number | null;
  total: number | null;
  /** Checklists only: the steps (or whole tasks) rated Needs Practice. */
  needs_practice: string[];
}

export interface FocusSkill {
  skill_id: string;
  title: string;
  chapter: number;
  area: string;
  /** What flags it, newest first: every weak result since its last good one. */
  evidence: SkillEvidence[];
  /** Published quizzes covering the skill; show the ones in the student's own quiz list. */
  quiz_ids: string[];
  /** BKT's P(the student knows the skill), 0-1. Absent from a server or cached read from before it was sent. */
  mastery?: number;
}

/**
 * The skills Bayesian Knowledge Tracing says the student hasn't mastered yet,
 * least mastered first, from their quiz answers and Patient Case / Return
 * Demonstration checklist ratings.
 */
/** The student's whole standing, from BKT and their graded work (web study-profile.ts). */
export interface StudyProfile {
  /** Mean BKT mastery over every skill with results, 0-1; null with none. */
  mastery: number | null;
  skills: number;
  mastered: number;
  /** Weakest first. */
  chapters: { chapter: number; area: string; mastery: number; skills: number }[];
}

export interface SkillFocus {
  skills: FocusSkill[];
  /** Absent from a server, or a cached read, from before it was sent. */
  overall: StudyProfile | null;
  /** The student's latest at-risk prediction flags them. */
  at_risk: boolean;
}

export async function fetchSkillFocus(): Promise<CachedResult<SkillFocus>> {
  const result = await cachedGet<{ skills: FocusSkill[]; overall?: StudyProfile; at_risk?: boolean }>(
    '/api/student/library/focus',
  );
  return {
    ...result,
    data: { skills: result.data.skills ?? [], overall: result.data.overall ?? null, at_risk: !!result.data.at_risk },
  };
}

// ---------------------------------------------------------------
// Skill mastery (Bayesian Knowledge Tracing over quiz answers and checklist ratings)
// ---------------------------------------------------------------

export interface SkillMastery {
  skill_id: string;
  title: string;
  /** The chance the student knows the skill after their last answer, 0 to 1. */
  mastery: number;
  /** Quiz answers and rated Patient Case or Return Demonstration tasks on the skill. */
  answers: number;
  /** Of those, the right answers and the Excellent or Satisfactory ratings. */
  correct: number;
  /** Where the skill's parameters came from: its own fit, its chapter's, or the cold start. */
  source: 'fitted' | 'chapter' | 'default';
}

/** The signed-in student's own estimates, weakest first. */
export async function fetchMySkillMastery(): Promise<CachedResult<SkillMastery[]>> {
  const result = await cachedGet<{ skills: SkillMastery[] }>('/api/student/skill-mastery');
  return { ...result, data: result.data.skills ?? [] };
}

/** One day on a skill's history: the mastery estimate after that day's last answer. */
export interface MasteryPoint {
  /** YYYY-MM-DD, Philippine time. */
  day: string;
  at: string;
  mastery: number;
  answers: number;
  correct: number;
}

export interface SkillMasteryHistory {
  skill_id: string;
  title: string;
  /** Its Taylor's chapter and skill area. Absent from a server, or a cached read, from before they were sent. */
  chapter?: number;
  area?: string;
  mastery: number;
  answers: number;
  points: MasteryPoint[];
}

/** The student's mastery of each skill over time, most practised skill first. */
export async function fetchMasteryHistory(): Promise<CachedResult<SkillMasteryHistory[]>> {
  const result = await cachedGet<{ skills: SkillMasteryHistory[] }>('/api/student/skill-mastery/history');
  return { ...result, data: result.data.skills ?? [] };
}

/** A student's estimates for their instructor, weakest first. */
export async function fetchStudentSkillMastery(studentId: string): Promise<CachedResult<SkillMastery[]>> {
  const result = await cachedGet<{ skills: SkillMastery[] }>(
    `/api/analytics/skill-mastery?student_id=${encodeURIComponent(studentId)}`,
  );
  return { ...result, data: result.data.skills ?? [] };
}

// ---------------------------------------------------------------
// Progress
// ---------------------------------------------------------------

export interface ProgressAttempt {
  id: string;
  /** The quiz taken; retakes share it. Absent from a server or cached read from before it was sent. */
  assessment_id?: string | null;
  score: number | null;
  submitted_at: string;
  time_taken_seconds: number | null;
  assessments: { title: string; category: string } | null;
}

export interface CompetencyScoreRecord {
  id: string;
  competency_id: string;
  score: number;
  source: string;
  remarks: string | null;
  created_at: string;
  competency_areas: { name: string } | null;
}

export interface Progress {
  attempts: ProgressAttempt[];
  competency_scores: CompetencyScoreRecord[];
}

export async function fetchProgress(): Promise<CachedResult<Progress>> {
  return cachedGet<Progress>('/api/student/progress');
}

// ---------------------------------------------------------------
// Assistance requests (ERD entity; raises the faculty help flag)
// ---------------------------------------------------------------

export interface AssistanceRequest {
  id: string;
  message: string;
  status: 'open' | 'acknowledged' | 'resolved';
  created_at: string;
  resolved_at?: string | null;
  patient_id: string | null;
  room_id: string | null;
  patients?: { name: string; room_number: string | null } | null;
}

export async function fetchAssistanceRequests(): Promise<CachedResult<AssistanceRequest[]>> {
  const result = await cachedGet<{ requests: AssistanceRequest[] }>('/api/student/assistance');
  return { ...result, data: result.data.requests ?? [] };
}

/**
 * Queues offline like the other clinical writes — a student who cannot reach
 * the server is exactly the one who may need help, so the call is kept rather
 * than dropped.
 */
export async function requestAssistance(
  message: string,
  patientId?: string | null,
): Promise<{ queued: boolean; request: AssistanceRequest | null }> {
  const body = { message, patient_id: patientId ?? null };
  try {
    const result = await api<{ request: AssistanceRequest }>('/api/student/assistance', {
      method: 'POST',
      body,
    });
    return { queued: false, request: result.request };
  } catch (err) {
    if (!isNetworkError(err)) throw err;
    await enqueueWrite({
      label: 'Assistance request',
      path: '/api/student/assistance',
      method: 'POST',
      body,
    });
    return { queued: true, request: null };
  }
}

export async function resolveAssistanceRequest(id: string): Promise<void> {
  await api('/api/student/assistance', { method: 'PATCH', body: { id, status: 'resolved' } });
}

// ---------------------------------------------------------------
// Profile
// ---------------------------------------------------------------

export async function updateProfile(name: string): Promise<User> {
  const result = await api<{ user: User }>('/api/users/profile', {
    method: 'PATCH',
    body: { name },
  });
  return result.user;
}

/** Mirrors web/app/lib/support.ts; the server refuses any other value. */
export type SupportTopic = 'problem' | 'question' | 'account' | 'suggestion' | 'other';

/** An uploaded proof image, as /api/support/attachments returns it. */
export interface SupportAttachment {
  path: string;
  name: string;
  type: string;
  size: number;
}

/** Mirrors SUPPORT_ATTACHMENTS in web/app/lib/support.ts. */
export const SUPPORT_MAX_IMAGES = 4;

/**
 * Uploads one already-shrunk JPEG for a Help & Support message. Like the
 * avatar, never queued offline: a cache file URI may be gone by the time a
 * replay ran.
 */
export async function uploadSupportImage(uri: string, name: string): Promise<SupportAttachment> {
  const form = new FormData();
  await appendFile(form, 'file', { uri, name, type: 'image/jpeg' });
  const result = await apiUpload<{ attachment: SupportAttachment }>('/api/support/attachments', form);
  return result.attachment;
}

/**
 * Help & Support: sends the message, with any uploaded images, to the
 * iCARE++ team, who answer by email. Not queued offline like the clinical
 * writes: the sender should know on the spot whether it went.
 */
export async function sendSupportRequest(input: {
  topic: SupportTopic;
  subject: string;
  message: string;
  attachments: SupportAttachment[];
}): Promise<void> {
  await api<{ ok: true }>('/api/support', {
    method: 'POST',
    body: { ...input, client: Platform.OS === 'web' ? 'Student web app' : `Mobile app · ${Platform.OS}` },
  });
}

/**
 * First-login password change for accounts an admin provisioned with a
 * temporary password. The server skips OTP verification while
 * `force_password_change` is set, so this is a single call. Voluntary changes
 * reuse the emailed-code reset flow above
 * ({@link requestPasswordReset} / {@link checkPasswordResetCode} / {@link resetPassword}).
 */
export async function completeForcedPasswordChange(
  newPassword: string,
): Promise<{ success: boolean }> {
  const result = await api<{ success: boolean; sessionToken?: string }>('/api/users/change-password', {
    method: 'POST',
    body: { newPassword },
  });
  // The change signs out every older token, this device's included.
  if (result.sessionToken) await replaceToken(result.sessionToken);
  return { success: result.success };
}

/**
 * Uploaded avatars are stored as a bucket path rather than a URL, so they only
 * become loadable after being exchanged for a signed URL. Google pictures are
 * already absolute and pass straight through.
 */
/**
 * Uploads a local image as the signed-in user's avatar and returns the stored
 * bucket path — feed it to `resolveAvatarUrl()` to display it.
 *
 * Deliberately not queued to the offline outbox: that queue replays JSON
 * bodies, and a cache file URI it replayed days later may well be gone.
 */
export async function uploadAvatar(uri: string): Promise<string> {
  const form = new FormData();
  await appendFile(form, 'avatar', { uri, name: 'avatar.jpg', type: 'image/jpeg' });
  const result = await apiUpload<{ path: string }>('/api/users/avatar', form);
  return result.path;
}

export async function resolveAvatarUrl(pictureUrl: string | null | undefined): Promise<string | null> {
  if (!pictureUrl) return null;
  if (!pictureUrl.startsWith('avatars/')) return pictureUrl;
  try {
    const result = await api<{ signedUrl: string }>(
      `/api/users/avatar-url?path=${encodeURIComponent(pictureUrl)}`,
    );
    return result.signedUrl ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------
// Reflections and goals (after a scenario is finalized or a skill
// assessment is scored). Mirrors web/app/lib/reflections.ts.
// ---------------------------------------------------------------

export type ReflectionSource = 'scenario' | 'assessment';

export interface GradedItem {
  title: string;
  skill_id: string | null;
  score: number;
  level: string;
  remarks: string | null;
}

export interface ReflectionFeedback {
  summary: string;
  strengths: { skill_id: string | null; note: string }[];
  improvements: { skill_id: string | null; note: string }[];
  suggested_goals: string[];
  source: 'ai' | 'rules';
}

export interface StudentGoal {
  id: string;
  text: string;
  skill_id: string | null;
  status: 'open' | 'met';
  created_at: string;
  met_at: string | null;
}

export interface ReflectionState {
  enabled: boolean;
  work: { title: string; score: number | null; graded_at: string | null; items: GradedItem[] };
  reflection: { text: string; updated_at: string } | null;
  goals: StudentGoal[];
  feedback: ReflectionFeedback | null;
  feedback_stale: boolean;
}

export async function fetchReflection(source: ReflectionSource, sourceId: string): Promise<ReflectionState> {
  return api<ReflectionState>(`/api/student/reflections?source_type=${source}&source_id=${encodeURIComponent(sourceId)}`);
}

export async function requestReflectionFeedback(source: ReflectionSource, sourceId: string): Promise<ReflectionFeedback> {
  const res = await api<{ feedback: ReflectionFeedback }>('/api/student/reflections/feedback', {
    method: 'POST',
    body: { source_type: source, source_id: sourceId },
  });
  return res.feedback;
}

export async function saveReflection(
  source: ReflectionSource,
  sourceId: string,
  reflection: string,
  goals: { text: string; skill_id: string | null }[],
): Promise<void> {
  await api('/api/student/reflections', {
    method: 'POST',
    body: { source_type: source, source_id: sourceId, reflection, goals },
  });
}

export async function fetchGoals(): Promise<StudentGoal[]> {
  const res = await api<{ goals: StudentGoal[] }>('/api/student/goals');
  return res.goals ?? [];
}

export async function setGoalStatus(goalId: string, status: 'open' | 'met'): Promise<void> {
  await api(`/api/student/goals/${goalId}`, { method: 'PATCH', body: { status } });
}

// ---------------------------------------------------------------
// Case presentations: a group reports a duty patient; its leader uploads the slides
// ---------------------------------------------------------------

export type CaseStatus = 'not_started' | 'draft' | 'submitted' | 'graded';

export interface CasePresentationInfo {
  id: string;
  title: string;
  instructions: string;
  deadline: string | null;
}

export interface CaseListItem {
  /** The student's own record of it; what /cases/:id opens. */
  id: string;
  status: CaseStatus;
  group_name: string;
  is_leader: boolean;
  file_name: string | null;
  submitted_at: string | null;
  graded_at: string | null;
  score: number | null;
  updated_at: string;
  late: boolean;
  presentation: CasePresentationInfo;
}

export interface CaseGroupMember {
  student_id: string;
  submission_id: string;
  name: string;
  picture_url: string | null;
  is_leader: boolean;
}

export interface CaseGroupInfo {
  id: string;
  name: string;
  section_name: string;
  leader_id: string | null;
  leader_name: string | null;
  status: CaseStatus;
  file: { name: string; size: number | null; type: 'pdf' | 'pptx'; uploaded_by_name: string | null } | null;
  submitted_at: string | null;
  late: boolean;
  /** Only once graded. */
  score: number | null;
  remarks: string;
  graded_at: string | null;
  members: CaseGroupMember[];
}

export type CaseLevel = 1 | 2 | 3 | 4;

export interface CaseDetail {
  id: string;
  status: CaseStatus;
  is_leader: boolean;
  presentation: CasePresentationInfo;
  group: CaseGroupInfo | null;
  /** The rubric levels, once graded. */
  ratings: { criterion: string; level: CaseLevel; remarks: string }[];
  criteria: { key: string; label: string; weight: number; levels: Record<CaseLevel, string> }[];
}

export async function fetchMyCases(): Promise<CachedResult<CaseListItem[]>> {
  const result = await cachedGet<{ cases: CaseListItem[] }>('/api/student/cases');
  return { ...result, data: result.data.cases ?? [] };
}

export async function fetchCase(id: string): Promise<CachedResult<CaseDetail>> {
  const result = await cachedGet<{ case: CaseDetail }>(`/api/student/cases/${id}`);
  return { ...result, data: result.data.case };
}

/** Short-lived links to the group's slides, for any member. */
export async function fetchCaseFile(id: string): Promise<{ url: string; embed: string; download: string }> {
  return api(`/api/student/cases/${id}/file`);
}

/** A file the leader picked to hand in. */
export interface CaseUpload {
  uri: string;
  name: string;
  mimeType: string;
  size: number;
}

/**
 * Hands in the group's slides (leader only): asks for a one-time Storage URL,
 * sends the file straight there, then tells the API it is in. Replaces an
 * earlier upload. Not queued offline: the file has to go now or not at all.
 */
export async function uploadCaseFile(id: string, file: CaseUpload): Promise<void> {
  const ticket = await api<{ path: string; uploadUrl: string }>(`/api/student/cases/${id}/upload-url`, {
    method: 'POST',
    body: { fileName: file.name, mime: file.mimeType, size: file.size },
  });

  let ok = false;
  try {
    const form = new FormData();
    form.append('cacheControl', '3600');
    if (Platform.OS === 'web') {
      form.append('', await (await fetch(file.uri)).blob(), file.name);
    } else {
      // React Native's FormData takes the file by its local uri.
      form.append('', { uri: file.uri, name: file.name, type: file.mimeType } as unknown as Blob);
    }
    const res = await fetch(ticket.uploadUrl, { method: 'PUT', headers: { 'x-upsert': 'false' }, body: form });
    ok = res.ok;
  } catch {
    ok = false;
  }
  if (!ok) throw new Error('The upload failed. Check your connection and try again.');

  await api(`/api/student/cases/${id}/file`, {
    method: 'POST',
    body: { path: ticket.path, file_name: file.name, file_size: file.size, mime: file.mimeType },
  });
}

// ---------------------------------------------------------------
// Library: study materials instructors publish per Taylor's skill
// ---------------------------------------------------------------

export type LibraryKind = 'video' | 'note' | 'pdf' | 'slides' | 'link';

export interface LibraryItem {
  id: string;
  kind: LibraryKind;
  title: string;
  description: string;
  youtube_id: string | null;
  file_name: string | null;
  url: string | null;
  published_at: string | null;
  author_name: string;
  /** The course it was shared for; null for a general material. */
  course?: { code: string; title: string } | null;
  seen: boolean;
}

export interface LibraryChapter {
  chapter: number;
  area: string;
  skills: { id: string; title: string; materials: LibraryItem[] }[];
}

export interface Library {
  chapters: LibraryChapter[];
  total: number;
  unseen: number;
}

export interface LibraryMaterialDetail {
  material: {
    id: string;
    skill_id: string;
    kind: LibraryKind;
    title: string;
    description: string;
    youtube_id: string | null;
    body_md: string | null;
    url: string | null;
    file_name: string | null;
    file_size: number | null;
    published_at: string | null;
    author_name: string;
  };
  skill: {
    id: string;
    label: string;
    area: string;
    goal: string;
    /** The skill's checklist, word for word. */
    steps: { stepNo: number; section: string | null; text: string }[];
  } | null;
  /** direct: a 10-minute signed link to the file; embed: a viewer page for it. */
  file: { direct: string; embed: string } | null;
}

export async function fetchLibrary(): Promise<CachedResult<Library>> {
  return cachedGet<Library>('/api/student/library');
}

/** Opening a material records that the student has seen it. */
export async function fetchLibraryMaterial(id: string): Promise<LibraryMaterialDetail> {
  return api<LibraryMaterialDetail>(`/api/student/library/${encodeURIComponent(id)}`);
}

// ---------------------------------------------------------------
// Instructor: courses and semester requirements (web migration 065)
// ---------------------------------------------------------------

export type TermStatus = 'upcoming' | 'current' | 'ended';

export interface CourseTerm {
  id: string;
  name: string;
  /** "2026-08-10" */
  starts_on: string;
  ends_on: string;
}

export interface InstructorCourse {
  id: string;
  course: { id: string; code: string; title: string };
  term: CourseTerm;
  sections: { id: string; name: string; has_group: boolean }[];
  student_count: number;
  requirement_count: number;
  /** Running terms only: students who have met every item. */
  progress: { complete: number; students: number } | null;
}

export type RequirementKind = 'activity' | 'count' | 'skill' | 'manual';

export interface CourseRequirement {
  id: string;
  position: number;
  kind: RequirementKind;
  title: string;
  /** What the item asks for, in words; the same text the web shows. */
  label: string;
  /** The linked activity was deleted. */
  removed: boolean;
  activity_type?: string | null;
  target_count: number | null;
  min_score: number | null;
}

export interface ItemProgress {
  done: boolean;
  /** graded: met by graded work. instructor: ticked, or marked done with a note. */
  source: 'graded' | 'instructor' | null;
  current: number;
  target: number;
  done_at: string | null;
  best_score: number | null;
  level: string | null;
  note: string | null;
}

export interface CourseStudent {
  id: string;
  name: string;
  picture_url: string | null;
  sex: 'male' | 'female' | null;
  /** "BSN 1101 · Group A" */
  group_label: string;
  done: number;
  total: number;
}

export interface CourseOfferingRef {
  id: string;
  course: { id: string; code: string; title: string };
  term: CourseTerm;
  status: TermStatus;
}

export interface CourseProgress {
  offering: CourseOfferingRef;
  requirements: CourseRequirement[];
  students: CourseStudent[];
  /** student id → requirement id → progress */
  progress: Record<string, Record<string, ItemProgress>>;
  /** requirement id → students who met it */
  totals: Record<string, number>;
}

export interface StudentRequirements {
  courses: {
    offering: CourseOfferingRef;
    requirements: CourseRequirement[];
    progress: Record<string, ItemProgress>;
    done: number;
    total: number;
  }[];
}

/** One checklist item as the student sees it: met or not, and where they stand. */
export interface OwnRequirement {
  id: string;
  /** "Quiz #1", numbered as on the instructor's pages. */
  name: string;
  /** What it asks for: "3 Quizzes passed at 75%+". */
  detail: string;
  done: boolean;
  /** Where the student stands on an item not met yet: "1 of 3 so far". Null once met. */
  status: string | null;
}

/** A course of a running term the signed-in student is on the roster of. */
export interface OwnCourse {
  id: string;
  course: { code: string; title: string };
  term: { name: string; starts_on: string; ends_on: string };
  instructor: string;
  requirements: OwnRequirement[];
}

/** The signed-in student's own course checklists (Home). */
export function fetchOwnCourses(): Promise<CachedResult<{ courses: OwnCourse[] }>> {
  return cachedGet('/api/student/courses');
}

export function fetchMyCourses(): Promise<CachedResult<{ offerings: InstructorCourse[] }>> {
  return cachedGet('/api/faculty/courses');
}

export function fetchCourseProgress(offeringId: string): Promise<CachedResult<CourseProgress>> {
  return cachedGet(`/api/faculty/courses/${offeringId}/progress`);
}

export function fetchStudentRequirements(studentId: string): Promise<CachedResult<StudentRequirements>> {
  return cachedGet(`/api/faculty/students/${studentId}/requirements`);
}

/**
 * Tick or untick one student on one item. Offline, the tick waits in the
 * outbox (the route is idempotent, so a replay is safe) and the screen keeps
 * its optimistic state; `progress` is then null.
 */
export async function setRequirementCheck(
  offeringId: string,
  requirementId: string,
  input: { student_id: string; checked: boolean; note?: string },
): Promise<{ queued: boolean; progress: ItemProgress | null }> {
  const path = `/api/faculty/courses/${offeringId}/requirements/${requirementId}/checks`;
  try {
    const result = await api<{ progress: ItemProgress }>(path, { method: 'POST', body: input });
    return { queued: false, progress: result.progress };
  } catch (err) {
    if (!isNetworkError(err)) throw err;
    await enqueueWrite({
      label: input.checked ? 'Requirement tick' : 'Requirement untick',
      path,
      method: 'POST',
      body: input,
    });
    return { queued: true, progress: null };
  }
}
