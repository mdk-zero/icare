import type { MlEvent } from './ml';
import { NDJSON, readNdjson } from './ndjson';
import { cachedFetch, clearRequestCache } from './request-cache';
import { recordRequest } from './telemetry';
import { resolveRubric, type ChecklistRating, type Rubric, type TaskRating } from './task-ratings';
import { reportNetworkFailure, reportNetworkSuccess } from './connectivity';
import { endDemo, isDemo } from './demo/session';
import { holdTabPresence, releaseTabPresence } from './tab-presence';
import type { ItemProgress, OfferingSummary, RequirementInput, RequirementRow, TermStatus } from './course-progress';
import type { GradingSplit } from './course-grading';
import type { ChecklistRow, ReadChecklist } from './checklist-import';
import type { StudentCase } from './student-cases';
import type { SkillMasteryHistory } from './mastery-history';
import type { FormRow, ReturnDemoForm } from './return-demo-forms';
import type { CatalogCourse, CurriculumAnalysis, CurriculumCourseInput, CurriculumCourseRow } from './curriculum';
import type { ScenarioKind } from './scenario-kind';
import type { PatientFill } from './ai/patient-fill';
import type { WorkKind } from './work-kinds';
import type { CohortMastery, SkillMastery } from './bkt';

export interface User {
  id: string;
  email: string;
  name: string;
  role: 'student' | 'faculty' | 'admin' | 'super_admin';
  /** 'program_chair' marks a Program Chair (080), who has a Dean's access but for managing Program Chairs; null for a Dean. */
  admin_title?: 'program_chair' | null;
  picture_url?: string | null;
  /** Null when unrecorded; the dashboard greeting drops the honorific then. */
  sex?: 'male' | 'female' | null;
  has_password?: boolean;
  /** A Google account is connected, so "Continue with Google" signs in too. */
  google_linked?: boolean;
  force_password_change?: boolean;
}

const USER_STORAGE_KEY = 'icare_user';
const TOKEN_STORAGE_KEY = 'icare_token';
const SESSION_ENDPOINT = '/api/auth/session';

function mirrorToStorage(user: User | null) {
  if (typeof window === 'undefined') return;
  if (user) {
    localStorage.setItem(USER_STORAGE_KEY, JSON.stringify(user));
    localStorage.setItem(TOKEN_STORAGE_KEY, 'logged_in');
  } else {
    localStorage.removeItem(USER_STORAGE_KEY);
    localStorage.removeItem(TOKEN_STORAGE_KEY);
  }
}

/**
 * The session cookie expires after seven days; the localStorage flags the UI
 * gates on never expire by themselves. When they disagree the app renders the
 * full authenticated shell while every request behind it 401s, so a dead
 * session has to end the client session too.
 *
 * A full-page navigation rather than a router push, so every in-memory cache
 * and the notification EventSource are torn down with the document.
 */
let sessionExpiryHandled = false;

function handleSessionExpired() {
  if (typeof window === 'undefined' || sessionExpiryHandled) return;
  sessionExpiryHandled = true;
  mirrorToStorage(null);
  releaseTabPresence();
  // A stray demo cookie would have the proxy bounce /login straight back here.
  endDemo();
  clearRequestCache();
  const next = window.location.pathname + window.location.search;
  window.location.replace(`/login?next=${encodeURIComponent(next)}`);
}

/**
 * The one request that actually reaches the network. Session expiry is handled
 * here so it is handled in exactly one place; authentication endpoints are
 * exempt, because a 401 from /api/auth/login is a wrong password, not a dead
 * session.
 *
 * A successful write drops every cached read. Reads and writes share this
 * function, so there is no way to mutate something and leave a stale copy of it
 * behind.
 */
async function sendRequest(input: string, init?: RequestInit): Promise<Response> {
  const method = (init?.method ?? 'GET').toUpperCase();
  const started = performance.now();
  let res: Response;
  try {
    res = await fetch(input, { credentials: 'include', ...init });
  } catch (err) {
    // Status 0: the request never got a response, which counts against reliability.
    if (!(err instanceof DOMException && err.name === 'AbortError')) {
      recordRequest(method, input, 0, performance.now() - started);
      reportNetworkFailure();
    }
    throw err;
  }
  recordRequest(method, input, res.status, performance.now() - started);
  reportNetworkSuccess();
  if (res.status === 401 && !input.startsWith('/api/auth/')) handleSessionExpired();
  if (method !== 'GET' && res.ok) clearRequestCache();
  return res;
}

/**
 * Every request in this module goes through here. GETs are served from the
 * in-memory response cache when one is warm, so returning to a page the user
 * has already opened costs no network round-trip.
 */
export async function apiFetch(input: string, init?: RequestInit): Promise<Response> {
  return cachedFetch(input, init, sendRequest);
}

export interface Patient {
  id: string;
  subject_id?: number;
  hadm_id?: number;
  mimic_id?: string;
  name: string;
  age: number;
  gender: string;
  room_number: string;
  diagnosis: string;
  admission_date?: string;
  vital_signs: {
    heart_rate: number | null;
    blood_pressure: string | null;
    temperature: number | null;
    respiratory_rate: number | null;
    oxygen_saturation: number | null;
  };
  labs?: Record<string, string | number | null>;
  medical_history?: string | null;
  created_by: string;
  created_at: string;
}

export interface StudentAssessment {
  id: string;
  title: string;
  description: string;
  category: string;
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
  attempt_count: number;
  last_submitted_at: string | null;
  /** Graded tries allowed. */
  max_attempts: number;
  /** Attempts that have run their course — submitted or expired. */
  attempts_used: number;
  /** 0 means the graded tries are used up. */
  attempts_remaining: number;
}

export interface AttemptQuestion {
  id: string;
  position: number;
  content: string;
  options: string[];
}

export interface StartedAttempt {
  attempt: { id: string; started_at: string };
  assessment: { id: string; title: string; time_limit_seconds: number | null };
  questions: AttemptQuestion[];
}

export interface CriteriaBreakdown {
  criteria_id: string;
  criteria_name: string;
  weight: number;
  correct: number;
  total: number;
  score: number;
  weighted_score: number;
}

export interface AttemptResult {
  score: number;
  correct: number;
  total: number;
  time_taken_seconds: number;
  criteria_breakdown?: CriteriaBreakdown[];
  results: {
    question_id: string;
    selected_index: number | null;
    correct_index: number;
    is_correct: boolean;
    explanation: string;
  }[];
}

// Authentication Functions
/** Sign-in was refused for too many attempts; `message` is the server's. */
export class LoginRateLimitedError extends Error {}

/**
 * The server failed, so the password was never checked. Kept apart from a
 * wrong password: showing "Invalid email or password" for a 500 sends people
 * through password resets that cannot help.
 */
export class LoginServerError extends Error {}

/**
 * Signs in on the web. Without `remember`, the session ends once the last tab
 * of it closes (lib/tab-presence); with it, it lasts seven days.
 */
export async function login(
  email: string,
  password: string,
  remember = false,
): Promise<{ user: User; sessionToken: string } | null> {
  // A real sign-in never mixes with a demo left open in this browser.
  endDemo();
  let res: Response;
  try {
    res = await apiFetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, remember, client: 'web' }),
    });
  } catch (err) {
    console.error('login() failed', err);
    return null;
  }
  if (res.status === 429) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new LoginRateLimitedError(data.error || 'Too many sign-in attempts. Please try again later.');
  }
  if (res.status >= 500) {
    throw new LoginServerError('Sign-in failed on our side, not because of your password. Please try again in a few minutes.');
  }
  try {
    if (!res.ok) return null;
    const { user, sessionToken } = (await res.json()) as { user: User; sessionToken: string };
    mirrorToStorage(user);
    holdTabPresence();
    return { user, sessionToken };
  } catch (err) {
    console.error('login() failed', err);
    return null;
  }
}

export async function logout(): Promise<void> {
  if (isDemo()) {
    // Nothing to tell the server: drop the demo's data so the next demo
    // starts from the original, and reload so no in-memory copy survives.
    // The cache isn't cleared here: that would make the page refetch on its
    // way out, and the reload drops it anyway.
    endDemo();
    mirrorToStorage(null);
    window.location.replace('/login');
    return;
  }
  mirrorToStorage(null);
  releaseTabPresence();
  // Logout returns to /login through the router, so the document — and with it
  // every cached read of the outgoing user's data — survives. Drop it here
  // rather than relying on the request below, which may never land.
  clearRequestCache();
  try {
    await apiFetch('/api/auth/logout', { method: 'POST' });
  } catch (err) {
    console.error('logout() failed', err);
  }
}

export function getCurrentUser(): User | null {
  if (typeof window === 'undefined') return null;
  const userStr = localStorage.getItem(USER_STORAGE_KEY);
  return userStr ? JSON.parse(userStr) : null;
}

export function isAuthenticated(): boolean {
  if (typeof window === 'undefined') return false;
  return localStorage.getItem(TOKEN_STORAGE_KEY) === 'logged_in';
}

export async function refreshCurrentUser(): Promise<User | null> {
  try {
    const res = await apiFetch(SESSION_ENDPOINT, { credentials: 'include' });
    // A server error says nothing about the session; keep what we had.
    if (res.status >= 500) return getCurrentUser();
    if (!res.ok) {
      mirrorToStorage(null);
      return null;
    }
    const { user } = (await res.json()) as { user: User | null };
    mirrorToStorage(user);
    return user;
  } catch {
    return getCurrentUser();
  }
}

// Profile API Functions
export async function updateProfile(updates: {
  name: string;
}): Promise<User | null> {
  try {
    const res = await apiFetch('/api/users/profile', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(updates),
    });
    if (!res.ok) {
      const data = (await res.json()) as { error?: string };
      throw new Error(data.error || 'Unable to update profile');
    }
    const { user } = (await res.json()) as { user: User };
    mirrorToStorage(user);
    return user;
  } catch (err) {
    console.error('updateProfile() failed', err);
    throw err;
  }
}

export async function uploadAvatar(file: File): Promise<{ path: string }> {
  try {
    const formData = new FormData();
    formData.append('avatar', file);

    const res = await apiFetch('/api/users/avatar', {
      method: 'POST',
      credentials: 'include',
      body: formData,
    });

    if (!res.ok) {
      const data = (await res.json()) as { error?: string };
      throw new Error(data.error || 'Unable to upload avatar');
    }

    const { path } = (await res.json()) as { path: string };
    return { path };
  } catch (err) {
    console.error('uploadAvatar() failed', err);
    throw err;
  }
}

/** Under the signed URL's hour, so a remembered one never expires on screen. */
const AVATAR_URL_TTL_MS = 50 * 60 * 1000;

/**
 * Each photo is signed once per viewer, not once per <Avatar>: a roster draws
 * the same people on every row and every visit, and a refusal (403) is never
 * cached by the response cache, so it used to be asked again each time. Kept
 * per viewer because a sign-out or impersonation can keep the document.
 */
const avatarUrls = new Map<string, { url: Promise<string | null>; at: number }>();
let avatarViewer: string | null = null;

export function getAvatarUrl(path: string): Promise<string | null> {
  const viewer = getCurrentUser()?.id ?? null;
  if (viewer !== avatarViewer) {
    avatarUrls.clear();
    avatarViewer = viewer;
  }
  const hit = avatarUrls.get(path);
  if (hit && Date.now() - hit.at < AVATAR_URL_TTL_MS) return hit.url;
  const url = signAvatar(path);
  avatarUrls.set(path, { url, at: Date.now() });
  return url;
}

async function signAvatar(path: string): Promise<string | null> {
  try {
    const res = await apiFetch(
      `/api/users/avatar-url?path=${encodeURIComponent(path)}`,
      { credentials: 'include' },
    );
    if (res.ok) return ((await res.json()) as { signedUrl: string }).signedUrl;
    // A refusal stands; a server error may not, so the next mount asks again.
    if (res.status >= 500) avatarUrls.delete(path);
    return null;
  } catch (err) {
    avatarUrls.delete(path);
    console.error('getAvatarUrl() failed', err);
    return null;
  }
}

export async function getDisplayAvatarUrl(
  pictureUrl: string | null | undefined,
): Promise<string | null> {
  if (!pictureUrl) return null;
  if (pictureUrl.startsWith('avatars/')) {
    return getAvatarUrl(pictureUrl);
  }
  return pictureUrl;
}

export async function requestPasswordChangeOtp(
  currentPassword: string,
): Promise<{ success: boolean; requiresOtp?: boolean; devOtp?: string; error?: string }> {
  try {
    const res = await apiFetch('/api/users/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ currentPassword }),
    });

    const data = (await res.json()) as {
      success?: boolean;
      requiresOtp?: boolean;
      devOtp?: string;
      error?: string;
    };
    if (!res.ok) {
      return {
        success: false,
        error: data.error || 'Unable to send verification code',
      };
    }
    if (data.requiresOtp) {
      return {
        success: false,
        requiresOtp: true,
        devOtp: data.devOtp,
        error: data.error,
      };
    }
    return { success: true };
  } catch (err) {
    console.error('requestPasswordChangeOtp() failed', err);
    return { success: false, error: 'Unable to send verification code' };
  }
}

export async function verifyPasswordChangeOtp(
  otp: string,
): Promise<{ success: boolean; error?: string }> {
  try {
    const res = await apiFetch('/api/users/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ otp, verifyOnly: true }),
    });

    const data = (await res.json()) as {
      success?: boolean;
      otpVerified?: boolean;
      error?: string;
    };
    if (!res.ok || !data.otpVerified) {
      return {
        success: false,
        error: data.error || 'Invalid or expired verification code',
      };
    }
    return { success: true };
  } catch (err) {
    console.error('verifyPasswordChangeOtp() failed', err);
    return { success: false, error: 'Unable to verify code' };
  }
}

export async function changePassword(
  currentPassword: string,
  newPassword: string,
  otp: string,
): Promise<{ success: boolean; error?: string }> {
  try {
    const res = await apiFetch('/api/users/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ currentPassword, newPassword, otp }),
    });

    const data = (await res.json()) as { success?: boolean; error?: string };
    if (!res.ok) {
      return { success: false, error: data.error || 'Unable to change password' };
    }
    return { success: true };
  } catch (err) {
    console.error('changePassword() failed', err);
    return { success: false, error: 'Unable to change password' };
  }
}

// Student API Functions
export async function fetchPatients(search?: string, abnormalOnly?: boolean): Promise<Patient[]> {
  try {
    const params = new URLSearchParams();
    if (search) params.set('search', search);
    if (abnormalOnly) params.set('abnormal_only', 'true');
    const query = params.toString();
    const res = await apiFetch(`/api/patients${query ? `?${query}` : ''}`, {
      credentials: 'include',
    });
    if (!res.ok) {
      console.error('fetchPatients() failed', res.status);
      return [];
    }
    const json = (await res.json()) as { patients: Patient[] };
    return json.patients ?? [];
  } catch (err) {
    console.error('fetchPatients() failed', err);
    return [];
  }
}

export async function fetchStudentAssessments(): Promise<StudentAssessment[]> {
  try {
    const res = await apiFetch('/api/student/assessments', { credentials: 'include' });
    if (!res.ok) {
      console.error('fetchStudentAssessments() failed', res.status);
      return [];
    }
    const json = (await res.json()) as { assessments: StudentAssessment[] };
    return json.assessments ?? [];
  } catch (err) {
    console.error('fetchStudentAssessments() failed', err);
    return [];
  }
}

export async function startAssessmentAttempt(
  assessmentId: string,
): Promise<StartedAttempt | null> {
  try {
    const res = await apiFetch(`/api/student/assessments/${assessmentId}/attempts`, {
      method: 'POST',
      credentials: 'include',
    });
    if (!res.ok) {
      console.error('startAssessmentAttempt() failed', res.status);
      return null;
    }
    return (await res.json()) as StartedAttempt;
  } catch (err) {
    console.error('startAssessmentAttempt() failed', err);
    return null;
  }
}

export async function submitAssessmentAttempt(
  attemptId: string,
  answers: { question_id: string; selected_index: number | null; time_spent_seconds?: number }[],
): Promise<AttemptResult | null> {
  try {
    const res = await apiFetch(`/api/student/attempts/${attemptId}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ answers }),
    });
    if (!res.ok) {
      console.error('submitAssessmentAttempt() failed', res.status);
      return null;
    }
    return (await res.json()) as AttemptResult;
  } catch (err) {
    console.error('submitAssessmentAttempt() failed', err);
    return null;
  }
}

// Vital signs (rule-based anomaly detection runs server-side)
export interface AnomalyReason {
  field: string;
  value: number;
  severity: 'warning' | 'critical';
  message: string;
}

export interface VitalReadingInput {
  patient_id: string;
  heart_rate?: number | null;
  bp_systolic?: number | null;
  bp_diastolic?: number | null;
  temperature_c?: number | null;
  respiratory_rate?: number | null;
  oxygen_saturation?: number | null;
  pain_score?: number | null;
  notes?: string | null;
}

export interface VitalReading {
  id: string;
  patient_id: string;
  recorded_by: string;
  recorded_at: string;
  heart_rate: number | null;
  bp_systolic: number | null;
  bp_diastolic: number | null;
  temperature_c: number | null;
  respiratory_rate: number | null;
  oxygen_saturation: number | null;
  pain_score: number | null;
  notes: string | null;
  is_anomaly: boolean;
  anomaly_reasons: AnomalyReason[];
  patients?: { name: string; room_number: string | null } | null;
  users?: { name: string; email: string } | null;
}

export async function submitVitalReading(
  input: VitalReadingInput,
): Promise<{ reading?: VitalReading; is_anomaly?: boolean; anomaly_reasons?: AnomalyReason[]; error?: string }> {
  try {
    const res = await apiFetch('/api/student/vitals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(input),
    });
    const json = (await res.json()) as {
      reading?: VitalReading;
      is_anomaly?: boolean;
      anomaly_reasons?: AnomalyReason[];
      error?: string;
    };
    if (!res.ok) {
      return { error: json.error || 'Unable to save reading' };
    }
    return json;
  } catch (err) {
    console.error('submitVitalReading() failed', err);
    return { error: 'Unable to save reading. Please try again.' };
  }
}

export async function fetchMyVitalReadings(patientId?: string): Promise<VitalReading[]> {
  try {
    const query = patientId ? `?patient_id=${encodeURIComponent(patientId)}` : '';
    const res = await apiFetch(`/api/student/vitals${query}`, { credentials: 'include' });
    if (!res.ok) {
      console.error('fetchMyVitalReadings() failed', res.status);
      return [];
    }
    const json = (await res.json()) as { readings: VitalReading[] };
    return json.readings ?? [];
  } catch (err) {
    console.error('fetchMyVitalReadings() failed', err);
    return [];
  }
}

export async function fetchFacultyVitalReadings(options?: {
  flaggedOnly?: boolean;
  patientId?: string;
  studentId?: string;
}): Promise<VitalReading[]> {
  try {
    const params = new URLSearchParams();
    if (options?.flaggedOnly) params.set('flagged', 'true');
    if (options?.patientId) params.set('patient_id', options.patientId);
    if (options?.studentId) params.set('student_id', options.studentId);
    const query = params.toString();
    const res = await apiFetch(`/api/faculty/vitals${query ? `?${query}` : ''}`, {
      credentials: 'include',
    });
    if (!res.ok) {
      console.error('fetchFacultyVitalReadings() failed', res.status);
      return [];
    }
    const json = (await res.json()) as { readings: VitalReading[] };
    return json.readings ?? [];
  } catch (err) {
    console.error('fetchFacultyVitalReadings() failed', err);
    return [];
  }
}

// Rooms (admin CRUD + student assignment)
export interface Room {
  id: string;
  campus_id: string | null;
  name: string;
  room_number: string;
  capacity: number;
  status: 'active' | 'inactive' | 'maintenance';
  description: string | null;
  created_at: string;
  updated_at: string;
  /** Students rostered to the room; not measured against `capacity`. */
  students_assigned: number;
  /** Patients occupying the room — this is what `capacity` limits. */
  patients_assigned: number;
  /** Floor-plan rectangle in grid units; all four null = not placed. */
  plan_x: number | null;
  plan_y: number | null;
  plan_w: number | null;
  plan_h: number | null;
  /** Wall the door is drawn in; null (or absent before migration 062) = south. */
  plan_door?: DoorSide | null;
}

export type DoorSide = 'n' | 'e' | 's' | 'w';

/** One room's floor-plan rectangle, or all-null to remove it from the plan. */
export interface RoomPlacement {
  id: string;
  x: number | null;
  y: number | null;
  w: number | null;
  h: number | null;
  /** Only sent when the door moved; needs migration 062. */
  door?: DoorSide;
}

export const WARD_FIXTURE_KINDS = [
  'corridor',
  'nurse_station',
  'stairs',
  'elevator',
  'restroom',
  'storage',
  'label',
] as const;
export type WardFixtureKind = (typeof WARD_FIXTURE_KINDS)[number];

/** Anything on the floor plan that is not a room (migration 062). */
export interface WardFixture {
  id: string;
  kind: WardFixtureKind;
  label: string;
  plan_x: number;
  plan_y: number;
  plan_w: number;
  plan_h: number;
}

/** The plan's fixtures; `enabled` is false until migration 062 is applied. */
/** A patient case or Return Demonstration given to students in one room (098). */
export interface RoomActivity {
  room_id: string;
  scenario_id: string;
  title: string;
  kind: ScenarioKind;
  /** The patient written into the case; null for a Return Demonstration. */
  patient: { name: string; age: number | null; sex: string } | null;
  time_limit_minutes: number | null;
  /** The groups doing it there, each with their date of performance. */
  groups: { key: string; label: string; count: number; deadline: string | null | 'mixed'; done: number }[];
  students: number;
  done: number;
  next_date: string | null;
}

/** The Wards page: the Dean's rooms and what is assigned in each; `enabled` false before 098. */
export async function fetchRoomActivities(): Promise<{ rooms: Room[]; activities: RoomActivity[]; enabled: boolean } | { error: string }> {
  try {
    const res = await apiFetch('/api/faculty/rooms/activities', { credentials: 'include' });
    if (!res.ok) return { error: await errorOf(res, 'Unable to load the rooms') };
    const json = (await res.json()) as { rooms?: Room[]; activities?: RoomActivity[]; enabled?: boolean };
    return { rooms: json.rooms ?? [], activities: json.activities ?? [], enabled: json.enabled ?? false };
  } catch (err) {
    console.error('fetchRoomActivities() failed', err);
    return { error: 'Unable to load the rooms' };
  }
}

export async function fetchWardFixtures(): Promise<{ fixtures: WardFixture[]; enabled: boolean }> {
  try {
    const res = await apiFetch('/api/admin/rooms/fixtures', { credentials: 'include' });
    if (!res.ok) {
      console.error('fetchWardFixtures() failed', res.status);
      return { fixtures: [], enabled: false };
    }
    const json = (await res.json()) as { fixtures?: WardFixture[]; enabled?: boolean };
    return { fixtures: json.fixtures ?? [], enabled: json.enabled ?? false };
  } catch (err) {
    console.error('fetchWardFixtures() failed', err);
    return { fixtures: [], enabled: false };
  }
}

/**
 * Saves changed room placements and, when `fixtures` is given, replaces the
 * plan's whole fixture set with it (new ones may carry a client-made uuid).
 */
export async function saveRoomLayout(
  positions: RoomPlacement[],
  fixtures?: WardFixture[],
): Promise<{ saved?: number; error?: string }> {
  try {
    const res = await apiFetch('/api/admin/rooms/layout', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(fixtures ? { positions, fixtures } : { positions }),
    });
    const json = (await res.json()) as { saved?: number; error?: string };
    if (!res.ok) return { error: json.error || 'Unable to save the floor plan' };
    return { saved: json.saved };
  } catch (err) {
    console.error('saveRoomLayout() failed', err);
    return { error: 'Unable to save the floor plan. Please try again.' };
  }
}

export interface RoomAssignment {
  id: string;
  student_id: string;
  shift: string | null;
  starts_at: string;
  ends_at: string | null;
  users?: { name: string; email: string } | null;
}

export async function fetchRooms(): Promise<Room[]> {
  try {
    const res = await apiFetch('/api/admin/rooms', { credentials: 'include' });
    if (!res.ok) {
      console.error('fetchRooms() failed', res.status);
      return [];
    }
    const json = (await res.json()) as { rooms: Room[] };
    return json.rooms ?? [];
  } catch (err) {
    console.error('fetchRooms() failed', err);
    return [];
  }
}

export async function fetchRoomDetail(
  id: string,
): Promise<{ room: Room; assignments: RoomAssignment[] } | null> {
  try {
    const res = await apiFetch(`/api/admin/rooms/${id}`, { credentials: 'include' });
    if (!res.ok) {
      console.error('fetchRoomDetail() failed', res.status);
      return null;
    }
    return (await res.json()) as { room: Room; assignments: RoomAssignment[] };
  } catch (err) {
    console.error('fetchRoomDetail() failed', err);
    return null;
  }
}

export async function createRoom(input: {
  name: string;
  room_number: string;
  capacity: number;
  status?: Room['status'];
  description?: string | null;
}): Promise<{ room?: Room; error?: string }> {
  try {
    const res = await apiFetch('/api/admin/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(input),
    });
    const json = (await res.json()) as { room?: Room; error?: string };
    if (!res.ok) return { error: json.error || 'Unable to create room' };
    return { room: json.room };
  } catch (err) {
    console.error('createRoom() failed', err);
    return { error: 'Unable to create room. Please try again.' };
  }
}

export async function updateRoom(
  id: string,
  updates: Partial<Pick<Room, 'name' | 'room_number' | 'capacity' | 'status' | 'description'>>,
): Promise<{ room?: Room; error?: string }> {
  try {
    const res = await apiFetch(`/api/admin/rooms/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(updates),
    });
    const json = (await res.json()) as { room?: Room; error?: string };
    if (!res.ok) return { error: json.error || 'Unable to update room' };
    return { room: json.room };
  } catch (err) {
    console.error('updateRoom() failed', err);
    return { error: 'Unable to update room. Please try again.' };
  }
}

export async function deleteRoom(id: string): Promise<{ success?: boolean; error?: string }> {
  try {
    const res = await apiFetch(`/api/admin/rooms/${id}`, {
      method: 'DELETE',
      credentials: 'include',
    });
    if (!res.ok) {
      const json = (await res.json()) as { error?: string };
      return { error: json.error || 'Unable to delete room' };
    }
    return { success: true };
  } catch (err) {
    console.error('deleteRoom() failed', err);
    return { error: 'Unable to delete room. Please try again.' };
  }
}

export async function assignStudentsToRoom(
  roomId: string,
  studentIds: string[],
  shift?: string | null,
): Promise<{ assignments?: RoomAssignment[]; error?: string }> {
  try {
    const res = await apiFetch(`/api/admin/rooms/${roomId}/assignments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ student_ids: studentIds, shift: shift ?? null }),
    });
    const json = (await res.json()) as { assignments?: RoomAssignment[]; error?: string };
    if (!res.ok) return { error: json.error || 'Unable to assign students' };
    return { assignments: json.assignments };
  } catch (err) {
    console.error('assignStudentsToRoom() failed', err);
    return { error: 'Unable to assign students. Please try again.' };
  }
}

export async function endRoomAssignment(
  roomId: string,
  assignmentId: string,
): Promise<{ success?: boolean; error?: string }> {
  try {
    const res = await apiFetch(`/api/admin/rooms/${roomId}/assignments`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ assignment_id: assignmentId }),
    });
    if (!res.ok) {
      const json = (await res.json()) as { error?: string };
      return { error: json.error || 'Unable to end assignment' };
    }
    return { success: true };
  } catch (err) {
    console.error('endRoomAssignment() failed', err);
    return { error: 'Unable to end assignment. Please try again.' };
  }
}

// Simulated EHR documentation (TPR / IVF / progress notes)
export type EhrType = 'tpr' | 'ivf' | 'note';

export interface EhrRecord {
  id: string;
  patient_id: string;
  created_at: string;
  // TPR
  shift?: string | null;
  temperature_c?: number | null;
  pulse?: number | null;
  respiration?: number | null;
  // IVF
  solution?: string;
  volume_ml?: number | null;
  rate_ml_hr?: number | null;
  site?: string | null;
  status?: 'ongoing' | 'completed' | 'discontinued';
  started_at?: string;
  ended_at?: string | null;
  // Notes
  content?: string;
  structured?: Record<string, unknown>;
  reviewed_by?: string | null;
  reviewed_at?: string | null;
  remarks?: string | null;
  patients?: { name: string; room_number: string | null } | null;
  /** The recorder; the patient chart also embeds their id, picture and sex for the avatar. */
  users?: {
    id?: string;
    name: string;
    email: string;
    picture_url?: string | null;
    sex?: 'male' | 'female' | null;
  } | null;
}

export async function fetchMyEhrRecords(type: EhrType, patientId?: string): Promise<EhrRecord[]> {
  try {
    const params = new URLSearchParams({ type });
    if (patientId) params.set('patient_id', patientId);
    const res = await apiFetch(`/api/student/ehr?${params}`, { credentials: 'include' });
    if (!res.ok) return [];
    const json = (await res.json()) as { records: EhrRecord[] };
    return json.records ?? [];
  } catch (err) {
    console.error('fetchMyEhrRecords() failed', err);
    return [];
  }
}

export async function createEhrRecord(
  payload: { type: EhrType; patient_id: string } & Record<string, unknown>,
): Promise<{ record?: EhrRecord; error?: string }> {
  try {
    const res = await apiFetch('/api/student/ehr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(payload),
    });
    const json = (await res.json()) as { record?: EhrRecord; error?: string };
    if (!res.ok) return { error: json.error || 'Unable to save record' };
    return { record: json.record };
  } catch (err) {
    console.error('createEhrRecord() failed', err);
    return { error: 'Unable to save record. Please try again.' };
  }
}

export async function updateIvfStatus(
  id: string,
  status: 'completed' | 'discontinued',
): Promise<{ record?: EhrRecord; error?: string }> {
  try {
    const res = await apiFetch('/api/student/ehr', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ id, status }),
    });
    const json = (await res.json()) as { record?: EhrRecord; error?: string };
    if (!res.ok) return { error: json.error || 'Unable to update record' };
    return { record: json.record };
  } catch (err) {
    console.error('updateIvfStatus() failed', err);
    return { error: 'Unable to update record. Please try again.' };
  }
}

export async function fetchFacultyEhrRecords(
  type: EhrType,
  options?: { patientId?: string; studentId?: string },
): Promise<EhrRecord[]> {
  try {
    const params = new URLSearchParams({ type });
    if (options?.patientId) params.set('patient_id', options.patientId);
    if (options?.studentId) params.set('student_id', options.studentId);
    const res = await apiFetch(`/api/faculty/ehr?${params}`, { credentials: 'include' });
    if (!res.ok) return [];
    const json = (await res.json()) as { records: EhrRecord[] };
    return json.records ?? [];
  } catch (err) {
    console.error('fetchFacultyEhrRecords() failed', err);
    return [];
  }
}

// Competency validation (faculty records competency_scores — the ML label source)
export interface CompetencyArea {
  id: string;
  name: string;
  description: string | null;
}

export interface CompetencyScore {
  id: string;
  competency_id: string;
  faculty_id?: string | null;
  source: string;
  score: number;
  attempt_id?: string | null;
  remarks: string | null;
  created_at: string;
  competency_areas?: { name: string } | null;
}

export async function fetchCompetencyAreas(): Promise<CompetencyArea[]> {
  try {
    const res = await apiFetch('/api/competencies', { credentials: 'include' });
    if (!res.ok) {
      console.error('fetchCompetencyAreas() failed', res.status);
      return [];
    }
    const json = (await res.json()) as { competencies: CompetencyArea[] };
    return json.competencies ?? [];
  } catch (err) {
    console.error('fetchCompetencyAreas() failed', err);
    return [];
  }
}

export async function fetchCompetencyScores(studentId: string): Promise<CompetencyScore[]> {
  try {
    const res = await apiFetch(
      `/api/faculty/competency-scores?student_id=${encodeURIComponent(studentId)}`,
      { credentials: 'include' },
    );
    if (!res.ok) {
      console.error('fetchCompetencyScores() failed', res.status);
      return [];
    }
    const json = (await res.json()) as { scores: CompetencyScore[] };
    return json.scores ?? [];
  } catch (err) {
    console.error('fetchCompetencyScores() failed', err);
    return [];
  }
}

export async function recordCompetencyScore(input: {
  student_id: string;
  competency_id: string;
  score: number;
  remarks?: string | null;
  attempt_id?: string | null;
}): Promise<{ score?: CompetencyScore; error?: string }> {
  try {
    const res = await apiFetch('/api/faculty/competency-scores', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(input),
    });
    const json = (await res.json()) as { score?: CompetencyScore; error?: string };
    if (!res.ok) return { error: json.error || 'Unable to record score' };
    return { score: json.score };
  } catch (err) {
    console.error('recordCompetencyScore() failed', err);
    return { error: 'Unable to record score. Please try again.' };
  }
}

// Faculty API Types
export interface FacultyStats {
  total_students: number;
  at_risk_students: number;
  active_alerts: number;
  completed_reviews: number;
  active_scenarios: number;
  pending_scenarios: number;
  /** Scenario submissions handed in and not yet finalized. */
  awaiting_review: number;
  /** Assignments past their deadline and not handed in. */
  overdue_assignments: number;
  /** Students with at least one overdue assignment. */
  students_behind: number;
}

/** The rest of the faculty landing page — see buildFacultyOverview on the server. */
export interface FacultyOverview {
  sections: {
    id: string;
    name: string;
    students: number;
    at_risk: number;
    overdue: number;
    completion: number | null;
    avg_recent: number | null;
    avg_prior: number | null;
    weekly: { week_start: string; average: number | null }[];
  }[];
  attention: {
    id: string;
    name: string;
    section: string | null;
    picture_url: string | null;
    sex: 'male' | 'female' | null;
    risk: string | null;
    probability: number | null;
    overdue: number;
    recent_avg: number | null;
    last_activity: string | null;
    open_assistance: number;
  }[];
  attention_total: number;
  review_queue: {
    total: number;
    items: { assignment_id: string; student_id: string; student_name: string; scenario_title: string; submitted_at: string }[];
  };
  due_soon: { kind: 'scenario' | 'return_demo' | 'quiz'; id: string; title: string; deadline: string; open: number }[];
  overdue_assignments: number;
  students_behind: number;
  cohort_avg_recent: number | null;
  cohort_avg_prior: number | null;
  scored_at: string | null;
}

export interface CreateStudentResponse {
  student: {
    id: string;
    email: string;
    name: string;
    role: string;
    section_id?: string | null;
    team_id?: string | null;
  };
  password?: string;
  warning?: string;
}

export interface FacultyStudent {
  id: string;
  name: string;
  email: string;
  picture_url?: string | null;
  sex?: 'male' | 'female' | null;
  section_id?: string | null;
  section?: string | null;
  /** When the account was made, i.e. when they were enrolled. */
  created_at?: string;
  /** Latest ML classification; null when the model has never scored them. */
  risk_level?: 'safe' | 'at_risk' | null;
  /**
   * When that classification was made. Each graded quiz or patient case
   * re-scores the student on its own, and the nightly run scores everyone.
   */
  assessed_at?: string | null;
  /** ISO timestamp of their most recent recorded activity, or null. */
  last_activity?: string | null;
  /** Their last sign-in (on the app, for a student); null if they never have. */
  last_login_at?: string | null;
  /** Detail endpoint only: averaged over submitted attempts, null if none. */
  average_score?: number | null;
  quiz_count?: number;
}

export interface SimulationScenario {
  id: string;
  title: string;
  description: string;
  category: string;
  patient_case: unknown;
  patient_id?: string | null;
  patient_name?: string | null;
  /** The course offering it was made for (migration 070); null for none. */
  offering_id?: string | null;
  /** Minutes the student has once they start (098); null for none. */
  time_limit_minutes?: number | null;
  learning_objectives: string[];
  is_ai_generated: boolean;
  student_count: number;
  /** The students it is assigned to (the viewer's own). */
  student_ids?: string[];
  /** Assignments not graded yet. */
  to_grade?: number;
  /** Who has it, by group, with their date of performance. */
  assigned_groups?: {
    key: string;
    label: string;
    count: number;
    student_ids: string[];
    deadline: string | null | "mixed";
    /** Graded already. */
    done: number;
  }[];
  /** The Taylor's chapters its skills come from. */
  chapters?: number[];
  created_at: string;
  /** Faculty's own wording per grading level; missing levels use the book's. Null before migration 046. */
  rubric?: Partial<Rubric> | null;
}

export interface ScenarioAssignment {
  id: string;
  scenario_id: string;
  scenario_title: string;
  /** Patient Case or Return Demonstration (migration 072). */
  kind?: ScenarioKind;
  student_id: string;
  student_name: string;
  student_picture_url?: string | null;
  student_sex?: 'male' | 'female' | null;
  /** The student's current group, if they are in one. */
  team_id?: string | null;
  team_name?: string | null;
  /** "BSN 1102 · Group 1": group names repeat across sections. */
  team_label?: string | null;
  /** The group the assignment was given through, if any. */
  assigned_team_id?: string | null;
  assigned_at: string;
  deadline: string;
  status: 'pending' | 'in_progress' | 'completed' | 'overdue';
  required: boolean;
  score?: number;
  completed_at?: string;
  time_taken?: number;
  submitted_at?: string | null;
  finalized_by?: string | null;
  /** Tasks on the scenario's checklist; null when the counts couldn't be read. */
  total_tasks?: number | null;
  /** How many of them the student performed; null when unknown. */
  completed_tasks?: number | null;
}

export interface ScenarioPerformance {
  id: string;
  student_id: string;
  student_name: string;
  scenario_id: string;
  scenario_title: string;
  score: number;
  max_score: number;
  time_taken: number;
  /** Tasks performed, and how many the scenario has. Null when unknown. */
  completed_tasks: number | null;
  total_tasks: number | null;
  completed_at: string;
}

/** One submitted quiz attempt, as the faculty Performance tab lists it. */
export interface StudentQuizAttempt {
  id: string;
  /** The quiz taken; retakes share it, so the Performance tab groups by it. */
  assessment_id: string | null;
  quiz_title: string;
  /** Percentage, or null for an attempt that was never scored. */
  score: number | null;
  submitted_at: string | null;
  started_at: string | null;
  time_taken_seconds: number | null;
  correct_answers: number | null;
  total_questions: number | null;
}

export interface ScenarioTask {
  id: string;
  title: string;
  description: string;
  category: 'assessment' | 'intervention' | 'medication' | 'communication' | 'documentation';
  points: number;
  is_completed: boolean;
}

export interface FacultyNotification {
  id: string;
  title: string;
  message: string;
  type: 'alert' | 'warning' | 'info' | 'success';
  is_read: boolean;
  created_at: string;
  student_id?: string;
  /** Set on a super admin's copy of a sign-up page account request. */
  access_request?: AccessRequestInfo;
  /** Set on an admin's copy of a faculty request to change a saved grade. */
  grade_edit_request?: GradeEditRequestInfo;
  /** An Admin's announcement to everyone, some roles, or chosen people. */
  announcement?: boolean;
  /** What the notification is about, for the page it links to (lib/notification-links). */
  data?: Record<string, unknown>;
}

export interface GradeEditRequestInfo {
  id: string;
  faculty_name: string;
  student_name: string;
  scenario_title: string;
  reason: string;
  status: AccessRequestStatus;
  resolved_by_name?: string;
}

/** Where a faculty member stands on changing one saved grade. */
export type GradeEditState =
  | { status: 'not_required' | 'none' }
  | {
      status: 'pending' | 'accepted' | 'declined';
      reason: string;
      requested_at: string;
      resolved_by_name: string | null;
      resolved_at: string | null;
    };

export type AccessRequestStatus = 'pending' | 'accepted' | 'declined';

export interface AccessRequestInfo {
  id: string;
  name: string;
  email: string;
  /** Absent on requests sent before the form asked for it. */
  sex?: 'female' | 'male';
  /** Sent through "Continue with Google"; the account is linked to it on creation. */
  google_linked?: boolean;
  status: AccessRequestStatus;
  resolved_by_name?: string;
}

export interface FacultyAlert {
  id: string;
  student_id: string;
  student_name: string;
  alert_type: string;
  severity: 'low' | 'medium' | 'high';
  description: string;
  status: 'pending' | 'reviewed' | 'resolved' | 'dismissed';
  created_at: string;
}

export interface FacultyReport {
  id: string;
  student_id: string;
  student_name: string;
  report_type: string;
  generated_at: string;
  pdf_url: string | null;
}

export interface FacultyPatient {
  id: string;
  subject_id?: number;
  hadm_id?: number;
  name: string;
  age: number;
  gender: string;
  /** Denormalized label synced from the linked room; also read by EHR/Vitals. */
  room_number: string;
  /** FK to the rooms table — the real room link. */
  room_id?: string | null;
  /** Joined room, embedded by the patients API for display. */
  room?: { id: string; name: string; room_number: string } | null;
  diagnosis: string;
  admission_date: string;
  /** Admission lifecycle; rows predating migration 034 read as admitted. */
  status?: 'admitted' | 'discharged';
  discharged_at?: string | null;
  vital_signs?: {
    heart_rate: number | null;
    blood_pressure: string | null;
    temperature: number | null;
    respiratory_rate: number | null;
    oxygen_saturation: number | null;
  };
  labs?: Record<string, string | number | null>;
  mimic_id: string;
  /** The courses the patient belongs to (migration 069). */
  course_ids?: string[];
}

/** A course a patient can be filed under: one the viewer teaches, or owns as Dean. */
export interface PatientCourseOption {
  id: string;
  code: string;
  title: string;
}

/** The patients a viewer may work with, and the courses they can file new ones under. */
export interface PatientRoster {
  patients: FacultyPatient[];
  courses: PatientCourseOption[];
  /** False until migration 069 is applied; the form then leaves courses out. */
  coursesEnabled: boolean;
}

export interface AuditLog {
  id: string;
  faculty_id: string;
  faculty_name: string;
  tab: string;
  action: string;
  details: string;
  target_type?: string | null;
  target_id?: string | null;
  metadata?: Record<string, unknown> | null;
  created_at: string;
}

export interface AuditLogInsert {
  /** Ignored by the server — the actor is derived from the session. */
  faculty_id?: string;
  /** Ignored by the server — the actor is derived from the session. */
  faculty_name?: string;
  tab: string;
  action: string;
  details: string;
  target_type?: string | null;
  target_id?: string | null;
  metadata?: Record<string, unknown> | null;
}

/** One kind of graded work's figures in the analytics summary (migration 085). */
export interface WorkKindSummary {
  average_score: number;
  graded: number;
  students: number;
}

// Warehouse-backed analytics (public.dw_analytics_summary via /api/analytics/summary)
export interface AnalyticsSummary {
  etl: { last_run_at: string | null; rows_loaded: Record<string, number> } | null;
  /** Sections represented in the current scope, with their student counts. */
  sections: { id: string; name: string; students: number; active_students: number }[];
  /**
   * From migration 085 the scores cover every kind of graded work (Patient
   * Cases, Quizzes, Case Presentations, Return Demonstrations) and `graded`
   * and `by_kind` are present; before it, quizzes only. Active students are
   * those who handed in any work in the period.
   */
  cohort: {
    total_students: number;
    /** Submitted quiz attempts. */
    submitted_attempts: number;
    /** Graded pieces of work of every kind (085). */
    graded?: number;
    average_score: number | null;
    active_students_30d: number;
    /** Per kind; a kind with nothing graded in scope is absent (085). */
    by_kind?: Partial<Record<WorkKind, WorkKindSummary>>;
  };
  /** `attempts` is how many graded pieces of work fell in the bucket. */
  weekly_trend: { week_start: string; average_score: number; attempts: number }[];
  /** `weekly_trend` split by group, attached when asked for with
   * `groupTrend`. `groups` is every group the viewer has, for stable colours;
   * `points` only the sections in scope. Null when the split couldn't be read. */
  group_trend?: {
    groups: { id: string; name: string; section_id: string }[];
    points: { group_id: string; week_start: string; average_score: number; attempts: number }[];
  } | null;
  /** The kinds of graded work to offer as criteria: a course's own, with a course. */
  course_kinds?: WorkKind[];
  competency_breakdown: Record<string, number>;
  competency_detail: {
    name: string;
    ratings: number;
    students: number;
    average_score: number;
    pass_rate_pct: number;
  }[];
  room_utilization: {
    name: string;
    room_number: string;
    status: string;
    capacity: number;
    assigned: number;
    utilization_pct: number;
  }[];
  clinical_activity: {
    vital_readings: number;
    anomalies: number;
    tpr_entries: number;
    ivf_records: number;
    progress_notes: number;
    notes_reviewed: number;
  };
  risk_distribution: Record<string, number>; // keys: 'safe' | 'at_risk'
  /** Ranked by average grade, same section/date scope as everything else. */
  top_students: {
    /** = users.id */
    student_key: string;
    name: string;
    /** Joined from users by the route; the warehouse keeps neither. */
    picture_url?: string | null;
    sex?: 'male' | 'female' | null;
    section: string | null;
    average_score: number;
    /** Graded pieces of work behind the average (quiz attempts before 085). */
    attempts: number;
    /** The student's average per kind (085). */
    by_kind?: Partial<Record<WorkKind, number>>;
  }[];
  /** Whichever model most recently issued a risk label — pairs with the
   * offline accuracy figure shipped in model-eval-snapshot.ts, since there is
   * no ground-truth outcome column to score predictions against live. */
  active_model: { kind: string | null; version: string | null } | null;
}

/** Trend granularity the server derived from the requested range. */
export type AnalyticsBucket = 'day' | 'week' | 'month' | 'year';

export interface AnalyticsFilters {
  /** Section ids; omitted/empty = every section the caller manages. */
  sectionIds?: string[];
  /** YYYY-MM-DD bounds. */
  from?: string;
  to?: string;
  /** One course assignment, the instructor's or of the Dean's courses: only its roster, its work and its term. */
  courseId?: string | null;
  /** Summary only: also attach `group_trend`, one series per group. */
  groupTrend?: boolean;
  /** Only these groups' students (a group id from `group_trend.groups`). */
  groupIds?: string[];
  /** Only these kinds of graded work, the criteria a course's grade is made of. */
  kinds?: WorkKind[];
}

export async function fetchAnalyticsSummary(
  filters: AnalyticsFilters = {},
  signal?: AbortSignal,
): Promise<{ summary: AnalyticsSummary | null; bucket: AnalyticsBucket }> {
  const params = new URLSearchParams();
  if (filters.sectionIds?.length) params.set('section_ids', filters.sectionIds.join(','));
  if (filters.from) params.set('from', filters.from);
  if (filters.to) params.set('to', filters.to);
  if (filters.courseId) params.set('offering_id', filters.courseId);
  if (filters.groupTrend) params.set('group_trend', '1');
  if (filters.groupIds?.length) params.set('group_ids', filters.groupIds.join(','));
  if (filters.kinds?.length) params.set('kinds', filters.kinds.join(','));
  const query = params.toString();

  try {
    const res = await apiFetch(`/api/analytics/summary${query ? `?${query}` : ''}`, {
      credentials: 'include',
      signal,
    });
    if (!res.ok) {
      console.error('fetchAnalyticsSummary() failed', res.status);
      return { summary: null, bucket: 'week' };
    }
    const json = (await res.json()) as { summary: AnalyticsSummary; bucket?: AnalyticsBucket };
    return { summary: json.summary ?? null, bucket: json.bucket ?? 'week' };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return { summary: null, bucket: 'week' };
    }
    console.error('fetchAnalyticsSummary() failed', err);
    return { summary: null, bucket: 'week' };
  }
}

/**
 * Every student in scope, in `top_students` order — the full list behind the
 * dashboard's top-5 card. Null when the request fails, so the page can tell
 * "nobody has submitted yet" apart from "couldn't load".
 */
export async function fetchStudentLeaderboard(
  filters: AnalyticsFilters = {},
): Promise<AnalyticsSummary['top_students'] | null> {
  const params = new URLSearchParams();
  if (filters.sectionIds?.length) params.set('section_ids', filters.sectionIds.join(','));
  if (filters.from) params.set('from', filters.from);
  if (filters.to) params.set('to', filters.to);
  if (filters.courseId) params.set('offering_id', filters.courseId);
  const query = params.toString();

  try {
    const res = await apiFetch(`/api/analytics/leaderboard${query ? `?${query}` : ''}`, {
      credentials: 'include',
    });
    if (!res.ok) {
      console.error('fetchStudentLeaderboard() failed', res.status);
      return null;
    }
    const json = (await res.json()) as { students?: AnalyticsSummary['top_students'] };
    return json.students ?? [];
  } catch (err) {
    console.error('fetchStudentLeaderboard() failed', err);
    return null;
  }
}

/** Plain-language reading of the dashboard, for the same filters. */
export interface AnalyticsNarrative {
  headline: string;
  overview: string;
  highlights: string[];
  watchouts: string[];
  actions: string[];
}

export async function generateAnalyticsNarrative(
  filters: AnalyticsFilters = {},
  signal?: AbortSignal,
): Promise<{ narrative?: AnalyticsNarrative; generated_at?: string; error?: string }> {
  const params = new URLSearchParams();
  if (filters.sectionIds?.length) params.set('section_ids', filters.sectionIds.join(','));
  if (filters.from) params.set('from', filters.from);
  if (filters.to) params.set('to', filters.to);
  if (filters.courseId) params.set('offering_id', filters.courseId);
  const query = params.toString();

  try {
    const res = await apiFetch(`/api/analytics/narrative${query ? `?${query}` : ''}`, {
      method: 'POST',
      credentials: 'include',
      signal,
    });
    const json = (await res.json()) as {
      narrative?: AnalyticsNarrative;
      generated_at?: string;
      error?: string;
    };
    if (!res.ok) {
      return { error: json.error || 'Unable to generate summary' };
    }
    return { narrative: json.narrative, generated_at: json.generated_at };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return {};
    console.error('generateAnalyticsNarrative() failed', err);
    return { error: 'Unable to generate summary' };
  }
}

export async function runWarehouseEtl(): Promise<{ rows_loaded?: Record<string, number>; error?: string }> {
  try {
    const res = await apiFetch('/api/admin/etl', { method: 'POST', credentials: 'include' });
    const json = (await res.json()) as { rows_loaded?: Record<string, number>; error?: string };
    if (!res.ok) return { error: json.error || 'ETL run failed' };
    return { rows_loaded: json.rows_loaded };
  } catch (err) {
    console.error('runWarehouseEtl() failed', err);
    return { error: 'ETL run failed. Please try again.' };
  }
}

// ---------------------------------------------------------------
// ML predictions + recommendations (Phase 3.8)
// ---------------------------------------------------------------

export interface PredictionExplanation {
  feature: string;
  value: number;
  cohort_mean: number;
  direction: 'increases_risk' | 'decreases_risk';
  weight: number;
}

export interface RiskPrediction {
  id: string;
  student_id: string;
  risk: 'safe' | 'at_risk';
  probability: number | null;
  features: Record<string, number>;
  explanations: PredictionExplanation[];
  predicted_at: string;
  ml_models: { kind: string; version: string; is_baseline: boolean } | null;
}

export async function fetchLatestPrediction(studentId: string): Promise<RiskPrediction | null> {
  try {
    const res = await apiFetch(`/api/faculty/predictions?student_id=${encodeURIComponent(studentId)}`, {
      credentials: 'include',
    });
    if (!res.ok) {
      console.error('fetchLatestPrediction() failed', res.status);
      return null;
    }
    const json = (await res.json()) as { prediction: RiskPrediction | null };
    return json.prediction ?? null;
  } catch (err) {
    console.error('fetchLatestPrediction() failed', err);
    return null;
  }
}

/** A student's BKT mastery per skill, weakest first; null if it couldn't be read. */
export async function fetchStudentSkillMastery(studentId: string): Promise<SkillMastery[] | null> {
  try {
    const res = await apiFetch(`/api/analytics/skill-mastery?student_id=${encodeURIComponent(studentId)}`, {
      credentials: 'include',
    });
    if (!res.ok) {
      console.error('fetchStudentSkillMastery() failed', res.status);
      return null;
    }
    const json = (await res.json()) as { skills: SkillMastery[] };
    return json.skills;
  } catch (err) {
    console.error('fetchStudentSkillMastery() failed', err);
    return null;
  }
}

/** BKT mastery rolled up per skill for an analytics filter; null if it couldn't be read. */
export async function fetchCohortMastery(
  sectionIds: readonly string[],
  courseId: string | null,
): Promise<CohortMastery | null> {
  const params = new URLSearchParams();
  if (sectionIds.length > 0) params.set('section_ids', sectionIds.join(','));
  if (courseId) params.set('offering_id', courseId);
  try {
    const res = await apiFetch(`/api/analytics/skill-mastery?${params}`, { credentials: 'include' });
    if (!res.ok) {
      console.error('fetchCohortMastery() failed', res.status);
      return null;
    }
    const json = (await res.json()) as { cohort: CohortMastery };
    return json.cohort;
  } catch (err) {
    console.error('fetchCohortMastery() failed', err);
    return null;
  }
}

export async function fetchAllPredictions(): Promise<RiskPrediction[]> {
  try {
    const res = await apiFetch('/api/faculty/predictions', { credentials: 'include' });
    if (!res.ok) {
      console.error('fetchAllPredictions() failed', res.status);
      return [];
    }
    const json = (await res.json()) as { predictions: RiskPrediction[] };
    return json.predictions ?? [];
  } catch (err) {
    console.error('fetchAllPredictions() failed', err);
    return [];
  }
}

/** Fraction of an ML job done, 0 to 1, as the service reports its steps. */
export type MlProgressHandler = (fraction: number) => void;

async function postMlJob(
  path: string,
  action: 'predict' | 'recommend',
  onProgress?: MlProgressHandler,
): Promise<{ result?: Record<string, unknown>; error?: string }> {
  try {
    const res = await apiFetch(path, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    });
    // Failures before the run starts are plain JSON; a started run streams.
    if (!res.ok || !res.body || !res.headers.get('content-type')?.includes(NDJSON)) {
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      return { error: json.error || 'ML run failed' };
    }
    for await (const line of readNdjson(res.body)) {
      const event = line as MlEvent;
      if ('error' in event) return { error: event.error };
      if ('result' in event) return { result: event.result };
      if (event.total > 0) onProgress?.(event.done / event.total);
    }
    return { error: 'ML run ended without a result. Please try again.' };
  } catch (err) {
    console.error('postMlJob() failed', path, err);
    return { error: 'ML run failed. Please try again.' };
  }
}

/** Admin: runs across the whole cohort. */
export async function runMlJob(
  action: 'predict' | 'recommend',
  onProgress?: MlProgressHandler,
): Promise<{ result?: Record<string, unknown>; error?: string }> {
  return postMlJob('/api/admin/ml', action, onProgress);
}

/** Faculty: the same jobs, scoped server-side to the caller's own sections. */
export async function runFacultyMlJob(
  action: 'predict' | 'recommend',
  onProgress?: MlProgressHandler,
): Promise<{ result?: Record<string, unknown>; error?: string }> {
  return postMlJob('/api/faculty/ml', action, onProgress);
}

// Faculty API Functions
export async function fetchFacultyDashboard(): Promise<{
  stats: FacultyStats;
  recent_activities: AuditLog[];
  overview: FacultyOverview | null;
} | null> {
  try {
    const res = await apiFetch('/api/faculty/dashboard', { credentials: 'include' });
    const json = (await res.json()) as {
      stats?: FacultyStats;
      recent_activities?: AuditLog[];
      overview?: FacultyOverview;
      error?: string;
    };
    if (!res.ok || !json.stats) {
      console.error('fetchFacultyDashboard() failed', json.error ?? res.status);
      return null;
    }
    return {
      stats: json.stats,
      recent_activities: json.recent_activities ?? [],
      overview: json.overview ?? null,
    };
  } catch (err) {
    console.error('fetchFacultyDashboard() failed', err);
    return null;
  }
}

export async function fetchFacultyStudents(riskLevel?: string, search?: string): Promise<FacultyStudent[]> {
  try {
    const res = await apiFetch('/api/faculty/students', { credentials: 'include' });
    const json = (await res.json()) as { students?: FacultyStudent[]; error?: string };
    if (!res.ok) {
      console.error('fetchFacultyStudents() failed', json.error);
      return [];
    }

    let students = json.students ?? [];

    // Risk level is not yet stored in the database; filtering by it is a no-op for now.
    if (riskLevel && riskLevel !== 'all') {
      // Placeholder: keep all students until risk scoring is implemented.
    }

    if (search) {
      const q = search.toLowerCase();
      students = students.filter(s =>
        s.name.toLowerCase().includes(q) ||
        s.email.toLowerCase().includes(q)
      );
    }

    return students;
  } catch (err) {
    console.error('fetchFacultyStudents() failed', err);
    return [];
  }
}

/** The app download link Instructors and Deans hand out; null while none is set up. */
export async function fetchAppLink(): Promise<string | null> {
  try {
    const res = await apiFetch('/api/faculty/app-link', { credentials: 'include' });
    if (!res.ok) return null;
    return ((await res.json()) as { url?: string | null }).url ?? null;
  } catch (err) {
    console.error('fetchAppLink() failed', err);
    return null;
  }
}

/** Emails these students the app download link; `warning` names any that didn't go out. */
export async function sendAppLink(
  studentIds: string[],
): Promise<{ sent: number; warning?: string } | { error: string }> {
  try {
    const res = await apiFetch('/api/faculty/app-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ student_ids: studentIds }),
    });
    const json = (await res.json().catch(() => ({}))) as { sent?: number; warning?: string; error?: string };
    if (!res.ok) return { error: json.error ?? 'Unable to send the app link' };
    return { sent: json.sent ?? 0, warning: json.warning };
  } catch (err) {
    console.error('sendAppLink() failed', err);
    return { error: 'Unable to send the app link' };
  }
}

export async function fetchFacultyStudentDetail(studentId: string): Promise<{
  student: FacultyStudent;
  performance_history: StudentQuizAttempt[];
  competencies: Record<string, number>;
} | null> {
  try {
    const res = await apiFetch(`/api/faculty/students/${studentId}`, { credentials: 'include' });
    const json = (await res.json()) as {
      student?: FacultyStudent;
      performance_history?: StudentQuizAttempt[];
      error?: string;
    };
    if (!res.ok || !json.student) {
      console.error('fetchFacultyStudentDetail() failed', json.error);
      return null;
    }

    return {
      student: json.student,
      // The student's submitted quiz attempts. Scenario runs are a separate
      // tab and come from fetchStudentScenarioHistory().
      performance_history: json.performance_history ?? [],
      // Real competency data comes from fetchCompetencyScores(); kept for shape compat.
      competencies: {},
    };
  } catch (err) {
    console.error('fetchFacultyStudentDetail() failed', err);
    return null;
  }
}

export async function fetchAtRiskStudents(): Promise<FacultyStudent[]> {
  const students = await fetchFacultyStudents();
  return students.filter((s) => s.risk_level === 'at_risk');
}

export async function fetchFacultyScenarios(): Promise<SimulationScenario[]> {
  try {
    const res = await apiFetch('/api/faculty/scenarios', {
      credentials: 'include',
    });
    const json = (await res.json()) as { scenarios?: SimulationScenario[]; error?: string };
    if (!res.ok) {
      console.error('fetchFacultyScenarios() failed', json.error);
      return [];
    }
    return json.scenarios ?? [];
  } catch (err) {
    console.error('fetchFacultyScenarios() failed', err);
    return [];
  }
}

export async function createScenario(
  scenario: Partial<SimulationScenario> & { skills?: SkillSelection[] },
): Promise<SimulationScenario | null> {
  try {
    const res = await apiFetch('/api/faculty/scenarios', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(scenario),
    });
    const json = (await res.json()) as { scenario?: SimulationScenario; error?: string };
    if (!res.ok || !json.scenario) {
      console.error('createScenario() failed', json.error);
      return null;
    }
    return json.scenario;
  } catch (err) {
    console.error('createScenario() failed', err);
    return null;
  }
}

/** A taught Taylor's chapter detected in a lesson. */
export interface LessonTopic {
  topic: string;
  /** The taught Taylor's chapter, or null for a new topic outside them. */
  chapter: number | null;
  /** The chapter's name, or the new topic's. */
  category: string;
}

export interface AnalyzedLesson {
  /** The lesson's extracted text, sent back when generating from it. */
  lessonText: string;
  topics: LessonTopic[];
  /**
   * Each topic's own text, by topic name, when the lesson is a long Taylor's
   * file: generating then uses only the ticked topics' sections.
   */
  sections?: Record<string, string>;
  /** Set when topic detection came back empty or failed; the text is still usable. */
  warning?: string;
}

export type LessonImportStage = 'uploading' | 'reading' | 'topics';

/**
 * Where an import is, as one percentage across its stages: sending the file
 * (0–35%, real bytes), the server reading it (35–90%, a PDF page step at a
 * time) and finding its topics (90%+).
 */
export interface LessonImportProgress {
  stage: LessonImportStage;
  percent: number;
}

const STAGE_SPAN: Record<LessonImportStage, [number, number]> = {
  uploading: [0, 35],
  reading: [35, 90],
  topics: [90, 100],
};

function stagePercent(stage: LessonImportStage, fraction: number): number {
  const [from, to] = STAGE_SPAN[stage];
  return Math.round(from + (to - from) * Math.min(1, Math.max(0, fraction)));
}

type AnalyzeEvent =
  | { type: 'progress'; stage: 'reading' | 'topics'; fraction: number }
  | {
      type: 'result';
      lesson_text: string;
      topics: LessonTopic[];
      sections?: Record<string, string>;
      warning?: string;
    }
  | { type: 'error'; error: string };

/** analyzeLesson for a demo: the same NDJSON events, read through fetch. */
async function analyzeLessonInDemo(
  url: string,
  file: File,
  onProgress?: (progress: LessonImportProgress) => void,
): Promise<AnalyzedLesson | { error: string }> {
  onProgress?.({ stage: 'uploading', percent: stagePercent('uploading', 1) });
  const formData = new FormData();
  formData.append('file', file);
  const res = await apiFetch(url, { method: 'POST', body: formData });
  if (!res.ok || !res.body) {
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    return { error: json.error || `Request failed (${res.status})` };
  }
  let outcome: AnalyzedLesson | { error: string } = { error: 'The lesson could not be read' };
  for await (const line of readNdjson(res.body)) {
    const event = line as AnalyzeEvent;
    if (event.type === 'progress') {
      onProgress?.({ stage: event.stage, percent: stagePercent(event.stage, event.fraction) });
    } else if (event.type === 'result') {
      outcome = { lessonText: event.lesson_text, topics: event.topics ?? [], sections: event.sections, warning: event.warning };
    } else if (event.type === 'error') {
      outcome = { error: event.error };
    }
  }
  return outcome;
}

/**
 * Uploads a lesson and returns its text and topics: the taught Taylor's
 * chapters it covers, then any new topics outside them. XMLHttpRequest rather
 * than apiFetch, since only it reports upload progress; the answer streams as
 * NDJSON progress events and ends in one result or error.
 */
export function analyzeLesson(
  file: File,
  onProgress?: (progress: LessonImportProgress) => void,
): Promise<AnalyzedLesson | { error: string }> {
  const url = '/api/faculty/scenarios/analyze-lesson';
  // XMLHttpRequest goes past the demo's fetch routing, so a demo asks by fetch.
  if (isDemo()) return analyzeLessonInDemo(url, file, onProgress);
  const started = performance.now();
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    let read = 0;
    let buffer = '';
    let outcome: AnalyzedLesson | { error: string } | null = null;

    // Consumes whole NDJSON lines as they arrive; a partial line waits for the rest.
    const drain = () => {
      buffer += xhr.responseText.slice(read);
      read = xhr.responseText.length;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let event: AnalyzeEvent;
        try {
          event = JSON.parse(line) as AnalyzeEvent;
        } catch {
          continue;
        }
        if (event.type === 'progress') {
          onProgress?.({ stage: event.stage, percent: stagePercent(event.stage, event.fraction) });
        } else if (event.type === 'result') {
          outcome = {
            lessonText: event.lesson_text,
            topics: event.topics ?? [],
            sections: event.sections,
            warning: event.warning,
          };
        } else if (event.type === 'error') {
          outcome = { error: event.error };
        }
      }
    };

    xhr.open('POST', url);
    xhr.withCredentials = true;
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress?.({ stage: 'uploading', percent: stagePercent('uploading', e.loaded / e.total) });
    };
    xhr.onprogress = () => {
      if (xhr.status === 200) drain();
    };
    xhr.onload = () => {
      recordRequest('POST', url, xhr.status, performance.now() - started);
      if (xhr.status === 401) handleSessionExpired();
      if (xhr.status !== 200) {
        // Failures before the stream starts (sign-in, a missing file) are plain JSON.
        let message = `Request failed (${xhr.status})`;
        try {
          message = (JSON.parse(xhr.responseText) as { error?: string }).error || message;
        } catch {
          // keep the status message
        }
        return resolve({ error: message });
      }
      drain();
      if (buffer.trim()) {
        buffer += '\n';
        drain();
      }
      resolve(outcome ?? { error: 'The lesson could not be read' });
    };
    xhr.onerror = () => {
      recordRequest('POST', url, 0, performance.now() - started);
      resolve({ error: 'Unable to read the lesson' });
    };

    const formData = new FormData();
    formData.append('file', file);
    onProgress?.({ stage: 'uploading', percent: 0 });
    xhr.send(formData);
  });
}

/**
 * A lesson, when given, grounds the scenario in its text (the prompt may then
 * be empty). Chapters are the taught Taylor's chapters the case centres on;
 * none lets the AI pick one.
 */
export async function generateAIScenario(
  prompt: string,
  patientId?: string,
  options: { lessonText?: string | null; chapters?: number[]; topics?: string[] } = {},
): Promise<(Partial<SimulationScenario> & { skills?: string[] }) | { error: string }> {
  try {
    const res = await apiFetch('/api/faculty/scenarios/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        prompt,
        patient_id: patientId,
        lesson_text: options.lessonText ?? undefined,
        chapters: options.chapters,
        topics: options.topics,
      }),
    });

    const json = (await res.json()) as {
      scenario?: Partial<SimulationScenario> & { skills?: string[] };
      error?: string;
    };
    if (!res.ok || !json.scenario) {
      return { error: json.error || `Request failed (${res.status})` };
    }

    return {
      skills: json.scenario.skills ?? [],
      title: json.scenario.title || 'AI Generated Patient Case',
      description: json.scenario.description || prompt,
      patient_case: json.scenario.patient_case || { generated_by_ai: true },
      learning_objectives: json.scenario.learning_objectives || ['Demonstrate clinical assessment skills'],
      is_ai_generated: true,
    };
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Unable to generate patient case' };
  }
}

export interface ScenarioBatchOptions {
  count: number;
  /** Taylor's chapter numbers; empty spreads the batch across every taught chapter. */
  chapters?: number[];
  /** Lesson topics outside the taught chapters, cycled with them. */
  topics?: string[];
  topic?: string;
  /** Titles to steer away from — used to chain sub-batches without repeats. */
  avoidTitles?: string[];
  /** Extracted lesson text; every scenario is then grounded in it. */
  lessonText?: string;
}

/** An unsaved scenario returned by batch generation, ready for review. */
export interface ScenarioDraft {
  title: string;
  description: string;
  category: string;
  patient_case: Record<string, unknown>;
  learning_objectives: string[];
  patient_id: string | null;
  /** The Taylor's chapter the case was built around, or null for a new topic. */
  chapter?: number | null;
  /** The lesson topic outside the taught chapters it was built on. */
  topic?: string | null;
  /** Taylor's skills the AI detected in the case. */
  skills?: string[];
}

/** Generates a library of scenarios in one request. Nothing is saved until createScenario(). */
export async function generateScenarioBatch(
  options: ScenarioBatchOptions,
  signal?: AbortSignal,
): Promise<{ scenarios: ScenarioDraft[]; warning?: string } | { error: string }> {
  try {
    const res = await apiFetch('/api/faculty/scenarios/generate-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      signal,
      body: JSON.stringify({
        count: options.count,
        chapters: options.chapters,
        topics: options.topics,
        topic: options.topic,
        avoid_titles: options.avoidTitles,
        lesson_text: options.lessonText,
      }),
    });

    const json = (await res.json()) as {
      scenarios?: ScenarioDraft[];
      warning?: string;
      error?: string;
    };

    if (!res.ok || !json.scenarios) {
      return { error: json.error || `Request failed (${res.status})` };
    }

    return { scenarios: json.scenarios, warning: json.warning };
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Unable to generate patient cases' };
  }
}

export async function suggestAIScenario(
  category?: string,
  patientId?: string,
): Promise<
  | { scenario: Partial<SimulationScenario>; patient_id: string; prompt: string }
  | { error: string }
> {
  try {
    const res = await apiFetch('/api/faculty/scenarios/suggest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ category, patient_id: patientId }),
    });

    const json = (await res.json()) as {
      scenario?: Partial<SimulationScenario>;
      patient_id?: string;
      prompt?: string;
      error?: string;
    };

    if (!res.ok || !json.scenario || !json.patient_id || !json.prompt) {
      return { error: json.error || `Request failed (${res.status})` };
    }

    return {
      scenario: json.scenario,
      patient_id: json.patient_id,
      prompt: json.prompt,
    };
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Unable to suggest patient case' };
  }
}

export async function updateScenario(
  id: string,
  scenario: Partial<SimulationScenario>,
): Promise<SimulationScenario | null> {
  try {
    const res = await apiFetch(`/api/faculty/scenarios/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(scenario),
    });
    const json = (await res.json()) as { scenario?: SimulationScenario; error?: string };
    if (!res.ok || !json.scenario) {
      console.error('updateScenario() failed', json.error);
      return null;
    }
    return json.scenario;
  } catch (err) {
    console.error('updateScenario() failed', err);
    return null;
  }
}

export async function deleteScenario(id: string): Promise<boolean> {
  try {
    const res = await apiFetch(`/api/faculty/scenarios/${id}`, {
      method: 'DELETE',
      credentials: 'include',
    });
    return res.ok;
  } catch (err) {
    console.error('deleteScenario() failed', err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Return Demonstrations (migration 072): Taylor's skill checklists, no patient
// ---------------------------------------------------------------------------

export interface ReturnDemoSummary {
  id: string;
  title: string;
  description: string;
  created_by: string | null;
  /** The course offering it was made for; null for none. */
  offering_id: string | null;
  created_at: string;
  /** Its skills in checklist order: the skill number and the task's title. */
  skills: { id: string; title: string }[];
  /** Your students given it, and how many of them are graded. */
  student_count: number;
  graded_count: number;
  /** Who has it, by group, with their date of performance. */
  assigned_groups?: {
    key: string;
    label: string;
    count: number;
    student_ids: string[];
    deadline: string | null | "mixed";
    /** Graded already. */
    done: number;
  }[];
  /** You made it (or are an admin), so may assign, edit or delete it. */
  can_edit?: boolean;
}

export interface ReturnDemoTask {
  id: string;
  skill_id: string | null;
  title: string;
  steps: number;
  /** The stored checklist, in order; an edit can't change a kept skill's variant. */
  step_titles?: string[];
  /** A student has a grade on it, so it can't be removed. */
  graded: boolean;
}

export interface ReturnDemoDetail extends ReturnDemoSummary {
  tasks: ReturnDemoTask[];
  /** The forms it includes (094), by key. */
  forms?: string[];
  /** Minutes the student has once they start (098); null for none. */
  time_limit_minutes?: number | null;
}

export interface ReturnDemoInput {
  title: string;
  description: string;
  offering_id: string | null;
  skills: SkillSelection[];
  /** Forms the student fills in alongside it (094), by key. */
  forms?: string[];
  /** An uploaded skills checklist, sent in place of skills. */
  checklist?: ChecklistRow[];
  /** Minutes the student has once they start (098); null for none. */
  time_limit_minutes?: number | null;
}

/** An uploaded form, as listed for the instructor to add (095). */
export type CustomForm = ReturnDemoForm & { created_by: string | null; created_at: string };

/** What was read from an uploaded PDF form, for the instructor to check before saving it. */
export interface ReadFormDraft {
  title: string;
  description: string;
  pages: { image: string; width: number; height: number }[];
  sections: ReturnDemoForm['sections'];
  /** A scan: the fields were read by eye and have no place on the page yet. */
  scanned: boolean;
}

/** One essay (097) on a student's attempt, as the instructor grades it. */
export interface EssayToGrade {
  question_id: string;
  question: string;
  /** The question's explanation: the instructor's grading notes. */
  guidance: string | null;
  position: number;
  answer_text: string;
  max_points: number;
  /** Null until graded. */
  points_awarded: number | null;
  feedback: string | null;
  graded_at: string | null;
  /** Claude graded it when the student handed it in; saving a change makes it the instructor's grade. */
  ai_graded: boolean;
}

export interface EssayAttempt {
  attempt_id: string;
  student_id: string;
  student_name: string;
  student_email: string;
  picture_url: string | null;
  sex: "male" | "female" | null;
  submitted_at: string | null;
  score: number | null;
  awaiting_grading: boolean;
  essays: EssayToGrade[];
}

/** The essays written on a quiz, by attempt; `studentId` narrows it to one student. */
export async function fetchQuizEssays(
  assessmentId: string,
  studentId?: string,
): Promise<{ attempts: EssayAttempt[]; error?: string }> {
  try {
    const query = studentId ? `?student_id=${encodeURIComponent(studentId)}` : "";
    const res = await apiFetch(`/api/faculty/assessments/${assessmentId}/essays${query}`, { credentials: "include" });
    const json = (await res.json().catch(() => ({}))) as { attempts?: EssayAttempt[]; error?: string };
    if (!res.ok) return { attempts: [], error: json.error ?? "Unable to load the essays" };
    return { attempts: json.attempts ?? [], error: json.error };
  } catch (err) {
    console.error("fetchQuizEssays() failed", err);
    return { attempts: [], error: "Unable to load the essays" };
  }
}

export interface QuizAnswerRow {
  question_id: string;
  position: number;
  type: string;
  question: string;
  options: string[];
  selected_index: number | null;
  selected_text: string | null;
  correct_index: number | null;
  correct_text: string | null;
  is_correct: boolean;
  explanation: string | null;
  time_spent_seconds: number | null;
  essay_points: number | null;
  essay_max_points: number | null;
}

export interface QuizAnswerAttempt {
  attempt_id: string;
  submitted_at: string | null;
  score: number | null;
  time_taken_seconds: number | null;
  answers: QuizAnswerRow[];
}

/** One student's answers on a quiz, by graded try, newest first. */
export async function fetchStudentQuizAnswers(
  assessmentId: string,
  studentId: string,
): Promise<{ attempts: QuizAnswerAttempt[]; error?: string }> {
  try {
    const res = await apiFetch(
      `/api/faculty/assessments/${assessmentId}/answers?student_id=${encodeURIComponent(studentId)}`,
      { credentials: "include" },
    );
    const json = (await res.json().catch(() => ({}))) as { attempts?: QuizAnswerAttempt[]; error?: string };
    if (!res.ok) return { attempts: [], error: json.error ?? "Unable to load the answers" };
    return { attempts: json.attempts ?? [] };
  } catch (err) {
    console.error("fetchStudentQuizAnswers() failed", err);
    return { attempts: [], error: "Unable to load the answers" };
  }
}

export interface EssaySuggestion {
  question_id: string;
  points: number;
  feedback: string;
}

/**
 * The AI's recommended points and feedback for an attempt's ungraded essays.
 * Nothing is saved. `reason` says why there are none: the student has not
 * allowed AI (no_consent) or the AI could not be reached (unavailable).
 */
export async function suggestEssayGrades(
  attemptId: string,
): Promise<{ suggestions: EssaySuggestion[]; reason?: "no_consent" | "unavailable"; error?: string }> {
  try {
    const res = await apiFetch(`/api/faculty/attempts/${attemptId}/essays/suggest`, { method: "POST", credentials: "include" });
    const json = (await res.json().catch(() => ({}))) as {
      suggestions?: EssaySuggestion[];
      reason?: "no_consent" | "unavailable";
      error?: string;
    };
    if (!res.ok) return { suggestions: [], error: json.error ?? "Unable to get a recommendation" };
    return { suggestions: json.suggestions ?? [], reason: json.reason };
  } catch (err) {
    console.error("suggestEssayGrades() failed", err);
    return { suggestions: [], error: "Unable to get a recommendation" };
  }
}

/** Grades essays on one attempt; the attempt's new score, and whether any essay is still ungraded. */
export async function gradeEssays(
  attemptId: string,
  grades: { question_id: string; points: number; feedback: string | null }[],
): Promise<{ score?: number; awaiting_grading?: boolean; error?: string }> {
  try {
    const res = await apiFetch(`/api/faculty/attempts/${attemptId}/essays`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ grades }),
    });
    const json = (await res.json().catch(() => ({}))) as { score?: number; awaiting_grading?: boolean; error?: string };
    if (!res.ok) return { error: json.error ?? "Unable to save the grades" };
    return json;
  } catch (err) {
    console.error("gradeEssays() failed", err);
    return { error: "Unable to save the grades" };
  }
}

/** The uploaded forms this instructor can add; `enabled` is false before migration 095. */
export async function fetchCustomForms(): Promise<{ forms: CustomForm[]; enabled: boolean }> {
  try {
    const res = await apiFetch('/api/faculty/return-demo-forms', { credentials: 'include' });
    if (!res.ok) return { forms: [], enabled: false };
    const json = (await res.json()) as { forms?: CustomForm[]; enabled?: boolean };
    return { forms: json.forms ?? [], enabled: json.enabled !== false };
  } catch (err) {
    console.error('fetchCustomForms() failed', err);
    return { forms: [], enabled: false };
  }
}

/** Reads an uploaded PDF form into pages and fields; nothing is saved yet. */
export async function readFormPdf(file: File): Promise<{ draft?: ReadFormDraft; error?: string }> {
  try {
    const form = new FormData();
    form.append('file', file);
    const res = await apiFetch('/api/faculty/return-demo-forms/read', { method: 'POST', credentials: 'include', body: form });
    if (!res.ok) return { error: await errorOf(res, "That form couldn't be read") };
    const json = (await res.json()) as { form?: ReadFormDraft };
    return json.form ? { draft: json.form } : { error: "That form couldn't be read" };
  } catch (err) {
    console.error('readFormPdf() failed', err);
    return { error: "That form couldn't be read. Check your connection and try again." };
  }
}

/** Keeps a checked form. */
export async function saveCustomForm(input: {
  title: string;
  description: string;
  pages: ReadFormDraft['pages'];
  sections: ReturnDemoForm['sections'];
}): Promise<{ form?: CustomForm; error?: string }> {
  try {
    const res = await apiFetch('/api/faculty/return-demo-forms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(input),
    });
    if (!res.ok) return { error: await errorOf(res, 'Unable to save the form') };
    const json = (await res.json()) as { form?: CustomForm };
    return json.form ? { form: json.form } : { error: 'Unable to save the form' };
  } catch (err) {
    console.error('saveCustomForm() failed', err);
    return { error: 'Unable to save the form' };
  }
}

/** Removes an uploaded form no Return Demonstration uses. */
export async function deleteCustomForm(key: string): Promise<{ error?: string }> {
  try {
    const id = key.replace(/^custom:/, '');
    const res = await apiFetch(`/api/faculty/return-demo-forms/${id}`, { method: 'DELETE', credentials: 'include' });
    if (!res.ok) return { error: await errorOf(res, 'Unable to remove the form') };
    return {};
  } catch (err) {
    console.error('deleteCustomForm() failed', err);
    return { error: 'Unable to remove the form' };
  }
}

/** A form on a student's Return Demonstration, with the rows they entered (094). */
export type SubmittedForm = ReturnDemoForm & {
  rows: FormRow[];
  submitted_at: string | null;
  updated_at: string | null;
};

/** The forms on one student's Return Demonstration, for the grading sheet; null when it can't be read. */
export async function fetchAssignmentForms(assignmentId: string): Promise<SubmittedForm[] | null> {
  try {
    const res = await apiFetch(`/api/faculty/scenarios/assignments/${assignmentId}/forms`, { credentials: 'include' });
    if (!res.ok) return null;
    const json = (await res.json()) as { forms?: SubmittedForm[] };
    return json.forms ?? [];
  } catch (err) {
    console.error('fetchAssignmentForms() failed', err);
    return null;
  }
}

/** An error message from a failed write, or a fallback. */
async function errorOf(res: Response, fallback: string): Promise<string> {
  try {
    const json = (await res.json()) as { error?: string };
    return json.error ?? fallback;
  } catch {
    return fallback;
  }
}

/** Every Return Demonstration you can see; `enabled` is false before migration 072. */
export async function fetchReturnDemos(): Promise<{ returnDemos: ReturnDemoSummary[]; enabled: boolean } | null> {
  try {
    const res = await apiFetch('/api/faculty/return-demos', { credentials: 'include' });
    const json = (await res.json()) as { return_demos?: ReturnDemoSummary[]; enabled?: boolean; error?: string };
    if (!res.ok) {
      console.error('fetchReturnDemos() failed', json.error);
      return null;
    }
    return { returnDemos: json.return_demos ?? [], enabled: json.enabled !== false };
  } catch (err) {
    console.error('fetchReturnDemos() failed', err);
    return null;
  }
}

export async function fetchReturnDemo(id: string): Promise<ReturnDemoDetail | null> {
  try {
    const res = await apiFetch(`/api/faculty/return-demos/${id}`, { credentials: 'include' });
    const json = (await res.json()) as { return_demo?: ReturnDemoDetail; error?: string };
    if (!res.ok || !json.return_demo) {
      console.error('fetchReturnDemo() failed', json.error);
      return null;
    }
    return json.return_demo;
  } catch (err) {
    console.error('fetchReturnDemo() failed', err);
    return null;
  }
}

export async function createReturnDemo(input: ReturnDemoInput): Promise<{ id?: string; error?: string }> {
  try {
    const res = await apiFetch('/api/faculty/return-demos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(input),
    });
    if (!res.ok) return { error: await errorOf(res, 'Unable to create the Return Demonstration') };
    const json = (await res.json()) as { return_demo?: { id: string } };
    return { id: json.return_demo?.id };
  } catch (err) {
    console.error('createReturnDemo() failed', err);
    return { error: 'Unable to create the Return Demonstration' };
  }
}

/** Reads a skills checklist file (PDF or Excel) into rows to check; nothing is saved. */
export async function readChecklistFile(file: File): Promise<{ checklist?: ReadChecklist; error?: string }> {
  try {
    const form = new FormData();
    form.append('file', file);
    const res = await apiFetch('/api/faculty/return-demos/read-checklist', { method: 'POST', credentials: 'include', body: form });
    if (!res.ok) return { error: await errorOf(res, "That file couldn't be read") };
    const json = (await res.json()) as { checklist?: ReadChecklist };
    return json.checklist ? { checklist: json.checklist } : { error: "That file couldn't be read" };
  } catch (err) {
    console.error('readChecklistFile() failed', err);
    return { error: "That file couldn't be read. Check your connection and try again." };
  }
}

export async function updateReturnDemo(id: string, patch: Partial<ReturnDemoInput>): Promise<{ error?: string }> {
  try {
    const res = await apiFetch(`/api/faculty/return-demos/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(patch),
    });
    if (!res.ok) return { error: await errorOf(res, 'Unable to update the Return Demonstration') };
    return {};
  } catch (err) {
    console.error('updateReturnDemo() failed', err);
    return { error: 'Unable to update the Return Demonstration' };
  }
}

export async function deleteReturnDemo(id: string): Promise<{ error?: string }> {
  try {
    const res = await apiFetch(`/api/faculty/return-demos/${id}`, { method: 'DELETE', credentials: 'include' });
    if (!res.ok) return { error: await errorOf(res, 'Unable to delete the Return Demonstration') };
    return {};
  } catch (err) {
    console.error('deleteReturnDemo() failed', err);
    return { error: 'Unable to delete the Return Demonstration' };
  }
}

export async function assignReturnDemo(
  id: string,
  input: { team_ids: string[]; student_ids: string[]; deadline: string; required: boolean; room_id?: string | null },
): Promise<{ assigned?: number; skipped?: number; error?: string }> {
  try {
    const res = await apiFetch(`/api/faculty/return-demos/${id}/assign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(input),
    });
    if (!res.ok) return { error: await errorOf(res, 'Unable to assign the Return Demonstration') };
    const json = (await res.json()) as { assigned?: number; skipped?: number };
    return { assigned: json.assigned ?? 0, skipped: json.skipped ?? 0 };
  } catch (err) {
    console.error('assignReturnDemo() failed', err);
    return { error: 'Unable to assign the Return Demonstration' };
  }
}

export async function fetchScenarioById(id: string): Promise<SimulationScenario | null> {
  try {
    const res = await apiFetch(`/api/scenarios/${id}`, {
      credentials: 'include',
    });
    const json = (await res.json()) as { scenario?: SimulationScenario; error?: string };
    if (!res.ok || !json.scenario) {
      console.error('fetchScenarioById() failed', json.error);
      return null;
    }
    return json.scenario;
  } catch (err) {
    console.error('fetchScenarioById() failed', err);
    return null;
  }
}

export async function fetchFacultyPatients(search?: string): Promise<FacultyPatient[]> {
  try {
    const params = new URLSearchParams();
    if (search) params.set('search', search);
    const query = params.toString();
    const res = await apiFetch(`/api/faculty/patients${query ? `?${query}` : ''}`, {
      credentials: 'include',
    });
    if (!res.ok) {
      console.error('fetchFacultyPatients() failed', res.status);
      return [];
    }
    const json = (await res.json()) as { patients: FacultyPatient[] };
    return json.patients ?? [];
  } catch (err) {
    console.error('fetchFacultyPatients() failed', err);
    return [];
  }
}

/** Like fetchFacultyPatients, with the courses new patients can be filed under. */
export async function fetchPatientRoster(): Promise<PatientRoster> {
  try {
    const res = await apiFetch('/api/faculty/patients', { credentials: 'include' });
    if (!res.ok) {
      console.error('fetchPatientRoster() failed', res.status);
      return { patients: [], courses: [], coursesEnabled: false };
    }
    const json = (await res.json()) as {
      patients?: FacultyPatient[];
      courses?: PatientCourseOption[];
      courses_enabled?: boolean;
    };
    return {
      patients: json.patients ?? [],
      courses: json.courses ?? [],
      coursesEnabled: json.courses_enabled ?? false,
    };
  } catch (err) {
    console.error('fetchPatientRoster() failed', err);
    return { patients: [], courses: [], coursesEnabled: false };
  }
}

export async function createFacultyPatient(
  patient: Partial<FacultyPatient>,
): Promise<{ patient?: FacultyPatient; error?: string }> {
  try {
    const res = await apiFetch('/api/faculty/patients', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(patient),
    });

    const json = (await res.json()) as { patient?: FacultyPatient; error?: string };
    if (!res.ok) {
      return { error: json.error || 'Unable to create patient' };
    }
    return { patient: json.patient };
  } catch (err) {
    console.error('createFacultyPatient() failed', err);
    return { error: 'Unable to create patient. Please try again.' };
  }
}

/**
 * Asks the AI to draft a simulated patient's chart for a condition. Age and
 * sex the instructor already chose are passed so the draft keeps them.
 */
export async function aiFillPatient(
  request: { condition: string; age?: number; gender?: 'M' | 'F' },
  signal?: AbortSignal,
): Promise<{ fill?: PatientFill; error?: string }> {
  try {
    const res = await apiFetch('/api/faculty/patients/ai-fill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(request),
      signal,
    });
    const json = (await res.json()) as { fill?: PatientFill; error?: string };
    if (!res.ok || !json.fill) {
      return { error: json.error || 'Unable to fill the chart with AI' };
    }
    return { fill: json.fill };
  } catch (err) {
    if (signal?.aborted) return { error: 'Cancelled' };
    console.error('aiFillPatient() failed', err);
    return { error: 'Unable to fill the chart with AI. Please try again.' };
  }
}

export async function updateFacultyPatient(
  id: string,
  patient: Partial<FacultyPatient>,
): Promise<{ patient?: FacultyPatient; error?: string }> {
  try {
    const res = await apiFetch('/api/faculty/patients', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ id, ...patient }),
    });

    const json = (await res.json()) as { patient?: FacultyPatient; error?: string };
    if (!res.ok) {
      return { error: json.error || 'Unable to update patient' };
    }
    return { patient: json.patient };
  } catch (err) {
    console.error('updateFacultyPatient() failed', err);
    return { error: 'Unable to update patient. Please try again.' };
  }
}

/**
 * Check a patient in or out. Check-out discharges and frees the bed;
 * check-in re-admits a discharged patient, optionally into a room.
 */
export async function setPatientAdmission(
  id: string,
  action: 'check_in' | 'check_out',
  roomId?: string | null,
): Promise<{ patient?: FacultyPatient; error?: string }> {
  try {
    const res = await apiFetch('/api/faculty/patients/admission', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ id, action, room_id: roomId ?? null }),
    });
    const json = (await res.json()) as { patient?: FacultyPatient; error?: string };
    if (!res.ok) {
      return { error: json.error || 'Unable to update admission status' };
    }
    return { patient: json.patient };
  } catch (err) {
    console.error('setPatientAdmission() failed', err);
    return { error: 'Unable to update admission status. Please try again.' };
  }
}

/**
 * Places patients into rooms without exceeding capacity (used after saving a
 * generated scenario library). mode 'fill' packs rooms; 'spread' balances them.
 */
export async function assignPatientRooms(
  patientIds: string[],
  mode: 'fill' | 'spread',
): Promise<{ assigned: number; unassigned: number } | { error: string }> {
  try {
    const res = await apiFetch('/api/faculty/patients/assign-rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ patient_ids: patientIds, mode }),
    });
    const json = (await res.json()) as { assigned?: number; unassigned?: number; error?: string };
    if (!res.ok) return { error: json.error || 'Unable to assign rooms' };
    return { assigned: json.assigned ?? 0, unassigned: json.unassigned ?? 0 };
  } catch (err) {
    console.error('assignPatientRooms() failed', err);
    return { error: 'Unable to assign rooms. Please try again.' };
  }
}

export async function deleteFacultyPatient(
  id: string,
): Promise<{ success?: boolean; error?: string }> {
  try {
    const res = await apiFetch('/api/faculty/patients', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ id }),
    });

    const json = (await res.json()) as { success?: boolean; error?: string };
    if (!res.ok) {
      return { error: json.error || 'Unable to delete patient' };
    }
    return { success: true };
  } catch (err) {
    console.error('deleteFacultyPatient() failed', err);
    return { error: 'Unable to delete patient. Please try again.' };
  }
}

export async function fetchFacultyReports(): Promise<FacultyReport[]> {
  await new Promise(resolve => setTimeout(resolve, 200));
  
  return [
    {
      id: 'report-001',
      student_id: 'student-001',
      student_name: 'Maria Cruz',
      report_type: 'competency',
      generated_at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
      pdf_url: null,
    },
    {
      id: 'report-002',
      student_id: 'student-002',
      student_name: 'Juan Reyes',
      report_type: 'performance',
      generated_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
      pdf_url: null,
    },
  ];
}

export async function generateFacultyReport(studentId: string, reportType: string = 'competency'): Promise<FacultyReport | null> {
  await new Promise(resolve => setTimeout(resolve, 500));
  
  return {
    id: `report-${Date.now()}`,
    student_id: studentId,
    student_name: 'Student Name',
    report_type: reportType,
    generated_at: new Date().toISOString(),
    pdf_url: null,
  };
}

export interface ServerNotification {
  id: string;
  type: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
  read_at: string | null;
  created_at: string;
}

// Server notification_type enum → the UI's display categories.
const NOTIFICATION_TYPE_MAP: Record<string, FacultyNotification['type']> = {
  vitals_anomaly: 'alert',
  at_risk_flag: 'alert',
  assistance_request: 'alert',
  deadline_reminder: 'warning',
  performance_validated: 'success',
  assignment_created: 'info',
  system: 'info',
};

/** Shared by the polled fetch and the live SSE stream. */
export function toFacultyNotification(n: ServerNotification): FacultyNotification {
  return {
    id: n.id,
    title: n.title,
    message: n.body,
    type: NOTIFICATION_TYPE_MAP[n.type] ?? 'info',
    is_read: n.read_at !== null,
    created_at: n.created_at,
    student_id: typeof n.data?.student_id === 'string' ? n.data.student_id : undefined,
    access_request: toAccessRequest(n.data),
    grade_edit_request: toGradeEditRequest(n.data),
    announcement: n.data?.kind === 'announcement' || undefined,
    data: n.data ?? undefined,
  };
}

function toGradeEditRequest(data: Record<string, unknown> | undefined): GradeEditRequestInfo | undefined {
  if (data?.kind !== 'grade_edit_request' || typeof data.request_id !== 'string') return undefined;
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  return {
    id: data.request_id,
    faculty_name: text(data.faculty_name),
    student_name: text(data.student_name),
    scenario_title: text(data.scenario_title),
    reason: text(data.reason),
    status: data.status === 'accepted' || data.status === 'declined' ? data.status : 'pending',
    resolved_by_name: typeof data.resolved_by_name === 'string' ? data.resolved_by_name : undefined,
  };
}

/** An admin's answer to a faculty request to change a saved grade. */
export async function resolveGradeEditRequest(
  requestId: string,
  status: 'accepted' | 'declined',
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await apiFetch(`/api/admin/grade-edit-requests/${encodeURIComponent(requestId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ status }),
    });
    if (res.ok) return { ok: true };
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    return { ok: false, error: json.error ?? 'Could not update the request' };
  } catch (err) {
    console.error('resolveGradeEditRequest() failed', err);
    return { ok: false, error: 'Connection error' };
  }
}

export async function fetchGradeEditState(assignmentId: string): Promise<GradeEditState | null> {
  try {
    const res = await apiFetch(`/api/faculty/scenarios/assignments/${assignmentId}/edit-request`, {
      credentials: 'include',
    });
    if (!res.ok) return null;
    return (await res.json()) as GradeEditState;
  } catch (err) {
    console.error('fetchGradeEditState() failed', err);
    return null;
  }
}

/** Asks the faculty member's admin for permission to change a saved grade. */
export async function requestGradeEdit(
  assignmentId: string,
  reason: string,
): Promise<{ ok: true; state: GradeEditState } | { ok: false; error: string }> {
  try {
    const res = await apiFetch(`/api/faculty/scenarios/assignments/${assignmentId}/edit-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ reason }),
    });
    const json = (await res.json().catch(() => ({}))) as GradeEditState & { error?: string };
    if (!res.ok) return { ok: false, error: json.error ?? 'Could not send the request' };
    return { ok: true, state: json };
  } catch (err) {
    console.error('requestGradeEdit() failed', err);
    return { ok: false, error: 'Connection error' };
  }
}

function toAccessRequest(data: Record<string, unknown> | undefined): AccessRequestInfo | undefined {
  if (data?.kind !== 'access_request' || typeof data.request_id !== 'string') return undefined;
  const status = data.status === 'accepted' || data.status === 'declined' ? data.status : 'pending';
  return {
    id: data.request_id,
    name: typeof data.name === 'string' ? data.name : '',
    email: typeof data.email === 'string' ? data.email : '',
    sex: data.sex === 'female' || data.sex === 'male' ? data.sex : undefined,
    google_linked: typeof data.google_sub === 'string' && data.google_sub.length > 0,
    status,
    resolved_by_name: typeof data.resolved_by_name === 'string' ? data.resolved_by_name : undefined,
  };
}

/**
 * Settles an account request for every super admin. Accepting is called once
 * the account exists; declining also tells the requester.
 */
export async function resolveAccessRequest(
  requestId: string,
  status: 'accepted' | 'declined',
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await apiFetch(`/api/super-admin/access-requests/${encodeURIComponent(requestId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ status }),
    });
    if (res.ok) return { ok: true };
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    return { ok: false, error: json.error ?? 'Could not update the request' };
  } catch (err) {
    console.error('resolveAccessRequest() failed', err);
    return { ok: false, error: 'Connection error' };
  }
}

/** One of the caller's notifications, for its own page when the live feed doesn't hold it. */
export async function fetchNotification(id: string): Promise<FacultyNotification | null> {
  try {
    const res = await apiFetch(`/api/notifications/${encodeURIComponent(id)}`, { credentials: 'include' });
    if (!res.ok) return null;
    const json = (await res.json()) as { notification?: ServerNotification };
    return json.notification ? toFacultyNotification(json.notification) : null;
  } catch (err) {
    console.error('fetchNotification() failed', err);
    return null;
  }
}

export async function fetchNotifications(): Promise<{ notifications: FacultyNotification[]; total: number; unread: number } | null> {
  try {
    const res = await apiFetch('/api/notifications', { credentials: 'include' });
    if (!res.ok) {
      console.error('fetchNotifications() failed', res.status);
      return null;
    }
    const json = (await res.json()) as { notifications: ServerNotification[]; unread: number };
    const notifications = (json.notifications ?? []).map(toFacultyNotification);
    return { notifications, total: notifications.length, unread: json.unread ?? 0 };
  } catch (err) {
    console.error('fetchNotifications() failed', err);
    return null;
  }
}

export async function fetchFacultyNotifications(): Promise<{ notifications: FacultyNotification[]; total: number; unread: number } | null> {
  return fetchNotifications();
}

export async function markNotificationRead(notificationId: string): Promise<boolean> {
  try {
    const res = await apiFetch('/api/notifications', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ id: notificationId }),
    });
    return res.ok;
  } catch (err) {
    console.error('markNotificationRead() failed', err);
    return false;
  }
}

export async function markAllNotificationsRead(): Promise<boolean> {
  try {
    const res = await apiFetch('/api/notifications', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ all: true }),
    });
    return res.ok;
  } catch (err) {
    console.error('markAllNotificationsRead() failed', err);
    return false;
  }
}

export async function fetchFacultyAlerts(status?: string): Promise<{ alerts: FacultyAlert[]; total: number; pending: number } | null> {
  try {
    const query = status && status !== 'all' ? `?status=${encodeURIComponent(status)}` : '';
    const res = await apiFetch(`/api/faculty/alerts${query}`, { credentials: 'include' });
    const json = (await res.json()) as {
      alerts?: FacultyAlert[];
      total?: number;
      pending?: number;
      error?: string;
    };
    if (!res.ok) {
      console.error('fetchFacultyAlerts() failed', json.error ?? res.status);
      return null;
    }
    return {
      alerts: json.alerts ?? [],
      total: json.total ?? 0,
      pending: json.pending ?? 0,
    };
  } catch (err) {
    console.error('fetchFacultyAlerts() failed', err);
    return null;
  }
}



export async function fetchAuditTrail(action?: string): Promise<AuditLog[]> {
  const params = new URLSearchParams();
  if (action) params.set('action', action);
  const res = await apiFetch(`/api/faculty/audit?${params.toString()}`);
  if (!res.ok) return [];
  const data = await res.json();
  return data.logs ?? [];
}

export async function logAuditAction(payload: AuditLogInsert): Promise<void> {
  try {
    await apiFetch('/api/faculty/audit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    // silently fail — audit should never break the app
  }
}

export function getCurrentFacultyUser(): { id: string; name: string } | null {
  if (typeof window === 'undefined') return null;
  const userStr = localStorage.getItem('icare_user');
  if (!userStr) return null;
  try {
    const user = JSON.parse(userStr);
    return { id: user.id, name: user.name };
  } catch {
    return null;
  }
}


/** Patient Cases by default; `kind` asks for Return Demonstrations, or both. */
export async function fetchScenarioAssignments(
  scenarioId?: string,
  kind: ScenarioKind | 'all' = 'patient_case',
): Promise<ScenarioAssignment[]> {
  try {
    const params = new URLSearchParams({ kind });
    if (scenarioId) params.set('scenario_id', scenarioId);
    const url = `/api/faculty/scenarios/assignments?${params}`;
    const res = await apiFetch(url, { credentials: 'include' });
    const json = (await res.json()) as { assignments?: ScenarioAssignment[]; error?: string };
    if (!res.ok) {
      console.error('fetchScenarioAssignments() failed', json.error);
      return [];
    }
    const assignments = json.assignments ?? [];
    return scenarioId ? assignments.filter((a) => a.scenario_id === scenarioId) : assignments;
  } catch (err) {
    console.error('fetchScenarioAssignments() failed', err);
    return [];
  }
}

export interface FacultyScenarioTask {
  id: string;
  title: string;
  description: string;
  category: 'assessment' | 'intervention' | 'medication' | 'communication' | 'documentation';
  points: number;
  verification: 'system' | 'faculty';
  system_trigger: 'vitals' | 'charting' | null;
  sort_order: number;
  /** False for a task faculty rated "not performed", though it has a row. */
  is_completed: boolean;
  completed_via: 'system' | 'faculty' | null;
  completed_at: string | null;
  /** Faculty's verbal rating, or N/A; null when unrated. Students get it once finalized. */
  rating: ChecklistRating | null;
  remarks: string | null;
}

/** One row of a task's sub-task checklist, with this assignment's rating of it. */
export interface GradingTaskStep {
  id: string;
  title: string;
  /** The Taylor's checklist steps it condenses, e.g. "Skill 1-7, steps 12–15". */
  source: string;
  rating: ChecklistRating | null;
}

/** A task on the faculty grading sheet: its completion state plus its sub-tasks. */
export interface GradingTask extends FacultyScenarioTask {
  /** Empty for a task graded as a whole. */
  steps: GradingTaskStep[];
}

/** A student assignment's scenario tasks with their completion state (faculty view). */
export async function fetchFacultyAssignmentTasks(assignmentId: string): Promise<{
  tasks: GradingTask[];
  status: string;
  ratingsEnabled: boolean;
  stepsEnabled: boolean;
  /** What each level means for this scenario (its own rubric, or the book's). */
  rubric: Rubric;
} | null> {
  try {
    const res = await apiFetch(`/api/faculty/scenarios/assignments/${assignmentId}/tasks`, {
      credentials: 'include',
    });
    const json = (await res.json()) as {
      tasks?: GradingTask[];
      status?: string;
      ratings_enabled?: boolean;
      steps_enabled?: boolean;
      rubric?: unknown;
      error?: string;
    };
    if (!res.ok) {
      console.error('fetchFacultyAssignmentTasks() failed', json.error);
      return null;
    }
    return {
      tasks: (json.tasks ?? []).map((t) => ({ ...t, steps: t.steps ?? [] })),
      status: json.status ?? 'pending',
      ratingsEnabled: json.ratings_enabled ?? true,
      stepsEnabled: json.steps_enabled ?? true,
      rubric: resolveRubric(json.rubric),
    };
  } catch (err) {
    console.error('fetchFacultyAssignmentTasks() failed', err);
    return null;
  }
}

type GradeSaveResult =
  | { ok: true; score?: number; rating: ChecklistRating | null }
  | { ok: false; error: string };

async function putTaskGrade(assignmentId: string, body: object, label: string): Promise<GradeSaveResult> {
  try {
    const res = await apiFetch(`/api/faculty/scenarios/assignments/${assignmentId}/tasks`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as {
      error?: string;
      score?: number;
      rating?: ChecklistRating | null;
    };
    if (!res.ok) {
      console.error(`${label}() failed`, json.error);
      return { ok: false, error: json.error ?? 'Unable to save rating' };
    }
    // `score` is present only when the assignment was already finalized — a
    // correction to a locked grade, kept in sync with what students and
    // analytics read. `rating` is the task's overall level after the save.
    return { ok: true, score: json.score, rating: json.rating ?? null };
  } catch (err) {
    console.error(`${label}() failed`, err);
    return { ok: false, error: 'Unable to save rating' };
  }
}

/**
 * Set (or with `rating: null`, clear) faculty's verbal rating and/or note for
 * one task; a field left out keeps its saved value. Resolves to the server's
 * error message on failure, so a missing migration reads as that and not a
 * generic failure.
 */
export async function saveTaskRating(
  assignmentId: string,
  taskId: string,
  grade: { rating?: ChecklistRating | null; remarks?: string | null },
): Promise<GradeSaveResult> {
  return putTaskGrade(assignmentId, { task_id: taskId, ...grade }, 'saveTaskRating');
}

/**
 * Rate (or with `rating: null`, clear) some of a task's sub-tasks — one per
 * click, or every one at once. The task's overall level follows from them.
 */
export async function saveStepRatings(
  assignmentId: string,
  taskId: string,
  steps: { step_id: string; rating: ChecklistRating | null }[],
): Promise<GradeSaveResult> {
  return putTaskGrade(assignmentId, { task_id: taskId, steps }, 'saveStepRatings');
}

/**
 * Score the assignment from each task's rated share of its points. It locks
 * (completes) once every checklist row is graded; before that the save is
 * progress and `completed` is false, with `remaining` rows still to grade.
 */
export async function finalizeScenarioAssignment(
  assignmentId: string,
): Promise<{ assignment: ScenarioAssignment; score: number; completed: boolean; remaining: number } | null> {
  try {
    const res = await apiFetch(`/api/faculty/scenarios/assignments/${assignmentId}/finalize`, {
      method: 'POST',
      credentials: 'include',
    });
    const json = (await res.json()) as {
      assignment?: ScenarioAssignment;
      score?: number;
      completed?: boolean;
      remaining?: number;
      error?: string;
    };
    if (!res.ok || !json.assignment) {
      console.error('finalizeScenarioAssignment() failed', json.error);
      return null;
    }
    return {
      assignment: json.assignment,
      score: json.score ?? json.assignment.score ?? 0,
      completed: json.completed ?? json.assignment.status === 'completed',
      remaining: json.remaining ?? 0,
    };
  } catch (err) {
    console.error('finalizeScenarioAssignment() failed', err);
    return null;
  }
}

export async function assignScenarioToStudents(
  scenarioId: string,
  studentIds: string[],
  deadline: string,
  required: boolean,
  roomId: string | null = null,
): Promise<ScenarioAssignment[]> {
  try {
    const res = await apiFetch(`/api/faculty/scenarios/${scenarioId}/assign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ student_ids: studentIds, deadline, required, ...(roomId ? { room_id: roomId } : {}) }),
    });
    const json = (await res.json()) as { assignments?: ScenarioAssignment[]; error?: string };
    if (!res.ok || !json.assignments) {
      console.error('assignScenarioToStudents() failed', json.error);
      return [];
    }
    return json.assignments;
  } catch (err) {
    console.error('assignScenarioToStudents() failed', err);
    return [];
  }
}

export async function fetchStudentScenarioAssignments(_studentId: string): Promise<ScenarioAssignment[]> {
  try {
    const res = await apiFetch('/api/student/scenarios', { credentials: 'include' });
    const json = (await res.json()) as { assignments?: ScenarioAssignment[]; error?: string };
    if (!res.ok) {
      console.error('fetchStudentScenarioAssignments() failed', json.error);
      return [];
    }
    return json.assignments ?? [];
  } catch (err) {
    console.error('fetchStudentScenarioAssignments() failed', err);
    return [];
  }
}

export interface StudentScenarioTasksResult {
  tasks: FacultyScenarioTask[];
  assignment: {
    id: string;
    status: string;
    submitted_at: string | null;
    completed_at: string | null;
    score: number | null;
    time_taken: number | null;
  };
}

/** A student's own scenario tasks with their live completion state. */
export async function fetchStudentScenarioTasks(
  assignmentId: string,
): Promise<StudentScenarioTasksResult | null> {
  try {
    const res = await apiFetch(`/api/student/scenarios/${assignmentId}/tasks`, {
      credentials: 'include',
    });
    const json = (await res.json()) as {
      tasks?: FacultyScenarioTask[];
      assignment?: StudentScenarioTasksResult['assignment'];
      error?: string;
    };
    if (!res.ok || !json.assignment) {
      console.error('fetchStudentScenarioTasks() failed', json.error);
      return null;
    }
    return { tasks: json.tasks ?? [], assignment: json.assignment };
  } catch (err) {
    console.error('fetchStudentScenarioTasks() failed', err);
    return null;
  }
}

/** Hand the assignment in for faculty review — faculty verify and score it. */
export async function submitScenarioForReview(
  assignmentId: string,
  timeTaken: number,
): Promise<ScenarioAssignment | null> {
  try {
    const res = await apiFetch(`/api/student/scenarios/${assignmentId}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ time_taken: timeTaken }),
    });
    const json = (await res.json()) as { assignment?: ScenarioAssignment; error?: string };
    if (!res.ok || !json.assignment) {
      console.error('submitScenarioForReview() failed', json.error);
      return null;
    }
    return json.assignment;
  } catch (err) {
    console.error('submitScenarioForReview() failed', err);
    return null;
  }
}

/** "" means unrecorded — the API stores null and mobile drops the honorific. */
export type StudentSex = 'male' | 'female' | '';

/**
 * An instructor registers a student into one of the groups they supervise; the
 * account goes into that group's section. The temporary password comes back
 * too, with a `warning` when the invitation email didn't go out.
 */
/**
 * Registers a student into one of the instructor's groups, or with `teamId`
 * null into one of their sections alone, under "Not in a group".
 */
export async function createFacultyStudent(
  name: string,
  email: string,
  teamId: string | null,
  sex: StudentSex = '',
  sectionId?: string,
): Promise<{ data?: CreateStudentResponse; error?: string }> {
  try {
    const res = await apiFetch('/api/faculty/students', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(teamId ? { name, email, team_id: teamId, sex } : { name, email, section_id: sectionId, sex }),
    });

    const json = await res.json() as { student?: CreateStudentResponse['student']; password?: string; warning?: string; error?: string };

    if (!res.ok) {
      return { error: json.error || 'Unable to create student' };
    }

    return { data: { student: json.student!, password: json.password, warning: json.warning } };
  } catch (err) {
    console.error('createFacultyStudent() failed', err);
    return { error: 'Unable to create student. Please try again.' };
  }
}

export interface StudentUser {
  id: string;
  email: string;
  name: string;
  role: string;
  picture_url: string | null;
  sex: 'male' | 'female' | null;
  section_id: string | null;
  section: string | null;
}

export interface Section {
  id: string;
  name: string;
}

/** All sections (faculty/admin). */
export async function fetchSections(): Promise<Section[]> {
  try {
    const res = await apiFetch('/api/sections', { credentials: 'include' });
    const json = (await res.json()) as { sections?: Section[]; error?: string };
    if (!res.ok) {
      console.error('fetchSections() failed', json.error);
      return [];
    }
    return json.sections ?? [];
  } catch (err) {
    console.error('fetchSections() failed', err);
    return [];
  }
}

/** The signed-in faculty member's assigned sections (admin: all sections). */
export async function fetchFacultySections(): Promise<Section[]> {
  try {
    const res = await apiFetch('/api/faculty/sections', { credentials: 'include' });
    const json = (await res.json()) as { sections?: Section[]; error?: string };
    if (!res.ok) {
      console.error('fetchFacultySections() failed', json.error);
      return [];
    }
    return json.sections ?? [];
  } catch (err) {
    console.error('fetchFacultySections() failed', err);
    return [];
  }
}

export async function fetchAllStudentUsers(): Promise<StudentUser[]> {
  try {
    const res = await apiFetch('/api/faculty/students');
    const json = await res.json();

    if (!res.ok) {
      console.error('fetchAllStudentUsers() failed', json.error);
      return [];
    }

    return json.students ?? [];
  } catch (err) {
    console.error('fetchAllStudentUsers() failed', err);
    return [];
  }
}

export async function updateStudentUser(
  id: string,
  name: string,
  email: string,
  sectionId?: string,
  sex?: StudentSex,
): Promise<{ data?: StudentUser; error?: string }> {
  try {
    const res = await apiFetch('/api/faculty/students', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, name, email, section_id: sectionId, sex }),
    });

    const json = await res.json();

    if (!res.ok) {
      return { error: json.error || 'Unable to update student' };
    }

    return { data: json.student };
  } catch (err) {
    console.error('updateStudentUser() failed', err);
    return { error: 'Unable to update student. Please try again.' };
  }
}

export async function deleteStudentUser(
  id: string,
): Promise<{ success?: boolean; error?: string }> {
  try {
    const res = await apiFetch('/api/faculty/students', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    });

    const json = await res.json();

    if (!res.ok) {
      return { error: json.error || 'Unable to delete student' };
    }

    return { success: true };
  } catch (err) {
    console.error('deleteStudentUser() failed', err);
    return { error: 'Unable to delete student. Please try again.' };
  }
}

/** Every scenario assigned to one student, graded or not (the faculty view). */
/** One student's mastery of each skill over time, for their profile; null when it can't be read. */
export async function fetchStudentMasteryHistory(studentId: string): Promise<SkillMasteryHistory[] | null> {
  try {
    const res = await apiFetch(`/api/faculty/students/${encodeURIComponent(studentId)}/skill-mastery/history`, {
      credentials: 'include',
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { skills?: SkillMasteryHistory[] };
    return json.skills ?? [];
  } catch (err) {
    console.error('fetchStudentMasteryHistory() failed', err);
    return null;
  }
}

/** One student's case presentations, for their profile; empty when they can't be read. */
export async function fetchStudentCasesForFaculty(studentId: string): Promise<StudentCase[]> {
  try {
    const res = await apiFetch(`/api/faculty/students/${encodeURIComponent(studentId)}/cases`, { credentials: 'include' });
    if (!res.ok) return [];
    const json = (await res.json()) as { cases?: StudentCase[] };
    return json.cases ?? [];
  } catch (err) {
    console.error('fetchStudentCasesForFaculty() failed', err);
    return [];
  }
}

export async function fetchAssignmentsForStudent(
  studentId: string,
  kind: 'patient_case' | 'return_demo' = 'patient_case',
): Promise<ScenarioAssignment[]> {
  try {
    const res = await apiFetch(`/api/faculty/scenarios/assignments?student_id=${encodeURIComponent(studentId)}&kind=${kind}`, {
      credentials: 'include',
    });
    const json = (await res.json()) as { assignments?: ScenarioAssignment[]; error?: string };
    if (!res.ok) {
      console.error('fetchAssignmentsForStudent() failed', json.error);
      return [];
    }
    return json.assignments ?? [];
  } catch (err) {
    console.error('fetchAssignmentsForStudent() failed', err);
    return [];
  }
}

/** The graded ones among a student's assignments, as scenario results. */
export function scenarioHistoryFrom(assignments: readonly ScenarioAssignment[]): ScenarioPerformance[] {
  return assignments
    .filter((a) => a.status === 'completed')
    .map((a) => ({
      id: a.id,
      student_id: a.student_id,
      student_name: a.student_name,
      scenario_id: a.scenario_id,
      scenario_title: a.scenario_title,
      score: a.score ?? 0,
      max_score: 100,
      time_taken: a.time_taken ?? 0,
      completed_tasks: a.completed_tasks ?? null,
      total_tasks: a.total_tasks ?? null,
      completed_at: a.completed_at ?? a.assigned_at,
    }));
}

export async function fetchStudentScenarioHistory(studentId: string): Promise<ScenarioPerformance[]> {
  try {
    const res = await apiFetch(`/api/faculty/scenarios/assignments?student_id=${encodeURIComponent(studentId)}`, {
      credentials: 'include',
    });
    const json = (await res.json()) as { assignments?: ScenarioAssignment[]; error?: string };
    if (!res.ok) {
      console.error('fetchStudentScenarioHistory() failed', json.error);
      return [];
    }

    return scenarioHistoryFrom(json.assignments ?? []);
  } catch (err) {
    console.error('fetchStudentScenarioHistory() failed', err);
    return [];
  }
}

export interface StudentAISummary {
  overview: string;
  strengths: string[];
  areas_for_improvement: string[];
  recommendations: string[];
}

export async function generateStudentSummary(
  studentId: string,
): Promise<{ summary?: StudentAISummary; generated_at?: string; error?: string }> {
  try {
    const res = await apiFetch(`/api/faculty/students/${studentId}/summary`, {
      method: 'POST',
      credentials: 'include',
    });
    const json = (await res.json()) as {
      summary?: StudentAISummary;
      generated_at?: string;
      error?: string;
    };

    if (!res.ok || !json.summary) {
      return { error: json.error || 'Unable to generate summary' };
    }

    return { summary: json.summary, generated_at: json.generated_at };
  } catch (err) {
    console.error('generateStudentSummary() failed', err);
    return { error: 'Unable to generate summary. Please try again.' };
  }
}

// ---------------------------------------------------------------------------
// Taylor's skills catalog and skill-built scenarios
// ---------------------------------------------------------------------------

export interface SkillSummary {
  /** "1-7" */
  id: string;
  chapter: number;
  chapterId: string;
  /** The skill area (chapter), e.g. "Vital Signs". */
  area: string;
  title: string;
}

export interface SkillDetail extends SkillSummary {
  goal: string;
  steps: { id: string | null; position: number; stepNo: number; section: string | null; text: string }[];
  variants: { sections: string[]; alternatives: boolean; defaults: string[] };
}

/** A skill chosen for a scenario, with the variants to include (defaults when omitted). */
export interface SkillSelection {
  id: string;
  sections?: string[];
  /** Checklist steps left out, by position, when the setting doesn't call for them. */
  skipped?: number[];
}

export interface SkillSuggestion {
  id: string;
  reason: string;
}

export async function fetchSkillCatalog(): Promise<SkillSummary[]> {
  try {
    const res = await apiFetch('/api/skills', { credentials: 'include' });
    const json = (await res.json()) as { skills?: SkillSummary[] };
    return res.ok ? (json.skills ?? []) : [];
  } catch (err) {
    console.error('fetchSkillCatalog() failed', err);
    return [];
  }
}

export async function fetchSkillDetails(ids: string[]): Promise<SkillDetail[]> {
  if (ids.length === 0) return [];
  try {
    const res = await apiFetch(`/api/skills?ids=${encodeURIComponent(ids.join(','))}`, { credentials: 'include' });
    const json = (await res.json()) as { skills?: SkillDetail[] };
    return res.ok ? (json.skills ?? []) : [];
  } catch (err) {
    console.error('fetchSkillDetails() failed', err);
    return [];
  }
}

/** The Taylor's skills a scenario calls for, detected from its text. */
export async function suggestScenarioSkills(input: {
  title: string;
  description?: string;
  learning_objectives?: string[];
  patient_id?: string | null;
  lesson_text?: string | null;
}): Promise<{ suggestions: SkillSuggestion[]; source: 'ai' | 'keywords' } | { error: string }> {
  try {
    const res = await apiFetch('/api/faculty/scenarios/suggest-skills', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(input),
    });
    const json = (await res.json()) as { suggestions?: SkillSuggestion[]; source?: 'ai' | 'keywords'; error?: string };
    if (!res.ok) return { error: json.error ?? 'Unable to detect skills' };
    return { suggestions: json.suggestions ?? [], source: json.source ?? 'keywords' };
  } catch (err) {
    console.error('suggestScenarioSkills() failed', err);
    return { error: 'Unable to detect skills' };
  }
}

export interface ScenarioSkillTask {
  id: string;
  title: string;
  skill_id: string | null;
  /** How many students already have a grade on it. */
  graded: number;
}

export async function fetchScenarioSkillTasks(scenarioId: string): Promise<ScenarioSkillTask[] | null> {
  try {
    const res = await apiFetch(`/api/faculty/scenarios/${scenarioId}/skills`, { credentials: 'include' });
    const json = (await res.json()) as { tasks?: ScenarioSkillTask[] };
    return res.ok ? (json.tasks ?? []) : null;
  } catch (err) {
    console.error('fetchScenarioSkillTasks() failed', err);
    return null;
  }
}

export async function addScenarioSkills(
  scenarioId: string,
  skills: SkillSelection[],
): Promise<{ added: number } | { error: string }> {
  try {
    const res = await apiFetch(`/api/faculty/scenarios/${scenarioId}/skills`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ skills }),
    });
    const json = (await res.json()) as { added?: number; error?: string };
    return res.ok ? { added: json.added ?? 0 } : { error: json.error ?? 'Unable to add the skills' };
  } catch (err) {
    console.error('addScenarioSkills() failed', err);
    return { error: 'Unable to add the skills' };
  }
}

export async function removeScenarioTask(scenarioId: string, taskId: string): Promise<boolean> {
  try {
    const res = await apiFetch(`/api/faculty/scenarios/${scenarioId}/skills?task_id=${encodeURIComponent(taskId)}`, {
      method: 'DELETE',
      credentials: 'include',
    });
    return res.ok;
  } catch (err) {
    console.error('removeScenarioTask() failed', err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Teams
// ---------------------------------------------------------------------------

export interface TeamMemberInfo {
  id: string;
  name: string;
  picture_url: string | null;
  sex: 'male' | 'female' | null;
}

export interface FacultyTeam {
  id: string;
  section_id: string;
  name: string;
  /** Supervising faculty member, or null. */
  faculty_id: string | null;
  faculty_name: string | null;
  members: TeamMemberInfo[];
}

export interface TeamsOverview {
  /** False before migration 048. */
  enabled: boolean;
  /** False before migration 051 (faculty per group). */
  faculty_enabled: boolean;
  /** The signed-in user, so a faculty member can pick out their own groups. */
  viewer_id: string;
  /** Every faculty member, for an admin assigning groups; empty for faculty. */
  faculty: { id: string; name: string }[];
  sections: { id: string; name: string }[];
  teams: FacultyTeam[];
  students: (TeamMemberInfo & { section_id: string; team_id: string | null })[];
}

export async function fetchFacultyTeams(): Promise<TeamsOverview | null> {
  try {
    const res = await apiFetch('/api/faculty/teams', { credentials: 'include' });
    const json = (await res.json()) as TeamsOverview & { error?: string };
    if (!res.ok) {
      console.error('fetchFacultyTeams() failed', json.error);
      return null;
    }
    return json;
  } catch (err) {
    console.error('fetchFacultyTeams() failed', err);
    return null;
  }
}

async function teamRequest(url: string, method: string, body?: unknown): Promise<{ ok: true } | { error: string }> {
  try {
    const res = await apiFetch(url, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.ok) return { ok: true };
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    return { error: json.error ?? 'Something went wrong' };
  } catch (err) {
    console.error(`${method} ${url} failed`, err);
    return { error: 'Something went wrong' };
  }
}

export const createTeam = (sectionId: string, name: string) =>
  teamRequest('/api/faculty/teams', 'POST', { section_id: sectionId, name });

export const renameTeam = (teamId: string, name: string) =>
  teamRequest(`/api/faculty/teams/${teamId}`, 'PATCH', { name });

export const assignTeamFaculty = (teamId: string, facultyId: string | null) =>
  teamRequest(`/api/faculty/teams/${teamId}`, 'PATCH', { faculty_id: facultyId });

export const deleteTeam = (teamId: string) => teamRequest(`/api/faculty/teams/${teamId}`, 'DELETE');

export const moveStudentToTeam = (studentId: string, teamId: string | null) =>
  teamRequest('/api/faculty/teams/members', 'PUT', { student_id: studentId, team_id: teamId });

/** An instructor moving a student between two of their own groups; the reason goes to their dean. */
export const moveOwnGroupMember = (studentId: string, teamId: string, reason: string) =>
  teamRequest('/api/faculty/teams/members', 'PUT', { student_id: studentId, team_id: teamId, reason });

export const autoSplitTeams = (sectionId: string, count: number) =>
  teamRequest('/api/faculty/teams/auto', 'POST', { section_id: sectionId, count });

/** One group's averages over its members' individual grades. */
export interface GroupSummary {
  team_id: string;
  name: string;
  section_id: string;
  section_name: string | null;
  faculty_id: string | null;
  faculty_name: string | null;
  members: number;
  scenarios: { assigned: number; graded: number; cases: number; average: number | null };
  assessments: { taken: number; average: number | null };
  /** Absent from a server deployed before Return Demonstrations joined the card. */
  return_demos?: { assigned: number; graded: number; average: number | null };
  case_presentations?: { submitted: number; graded: number; average: number | null };
}

export async function fetchGroupSummaries(
  courseId?: string | null,
): Promise<{ viewer_id: string | null; groups: GroupSummary[] } | null> {
  try {
    const query = courseId ? `?offering_id=${courseId}` : '';
    const res = await apiFetch(`/api/faculty/teams/summary${query}`, { credentials: 'include' });
    const json = (await res.json()) as { viewer_id?: string; groups?: GroupSummary[]; error?: string };
    if (!res.ok) {
      console.error('fetchGroupSummaries() failed', json.error);
      return null;
    }
    return { viewer_id: json.viewer_id ?? null, groups: json.groups ?? [] };
  } catch (err) {
    console.error('fetchGroupSummaries() failed', err);
    return null;
  }
}

/** What giving a group its case did: who got it, and who already had it. */
export interface GroupCaseResult {
  scenario_title: string;
  assigned: string[];
  skipped: string[];
}

/**
 * Give a group one case. Every member gets their own assignment of it and is
 * graded on their own; members who already have it are skipped.
 */
export async function assignGroupCase(
  teamId: string,
  input: { scenario_id: string; deadline: string; required?: boolean; room_id?: string | null },
): Promise<GroupCaseResult | { error: string }> {
  try {
    const res = await apiFetch(`/api/faculty/teams/${teamId}/assign-cases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(input),
    });
    const json = (await res.json().catch(() => ({}))) as Partial<GroupCaseResult> & { error?: string };
    if (!res.ok || !json.assigned) return { error: json.error ?? 'Something went wrong' };
    return { scenario_title: json.scenario_title ?? '', assigned: json.assigned, skipped: json.skipped ?? [] };
  } catch (err) {
    console.error('assignGroupCase() failed', err);
    return { error: 'Something went wrong' };
  }
}

// ---------------------------------------------------------------------------
// Reflections and goals
// ---------------------------------------------------------------------------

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
  source_type?: ReflectionSource | null;
  source_id?: string | null;
}

export interface ReflectionState {
  enabled: boolean;
  work: { title: string; score: number | null; graded_at: string | null; items: GradedItem[] };
  reflection: { text: string; updated_at: string } | null;
  goals: StudentGoal[];
  feedback: ReflectionFeedback | null;
  feedback_stale: boolean;
}

export async function fetchReflection(source: ReflectionSource, sourceId: string): Promise<ReflectionState | null> {
  try {
    const res = await apiFetch(`/api/student/reflections?source_type=${source}&source_id=${encodeURIComponent(sourceId)}`, {
      credentials: 'include',
    });
    if (!res.ok) return null;
    return (await res.json()) as ReflectionState;
  } catch (err) {
    console.error('fetchReflection() failed', err);
    return null;
  }
}

export async function requestReflectionFeedback(
  source: ReflectionSource,
  sourceId: string,
): Promise<ReflectionFeedback | { error: string }> {
  try {
    const res = await apiFetch('/api/student/reflections/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ source_type: source, source_id: sourceId }),
    });
    const json = (await res.json()) as { feedback?: ReflectionFeedback; error?: string };
    return res.ok && json.feedback ? json.feedback : { error: json.error ?? 'Unable to get feedback' };
  } catch (err) {
    console.error('requestReflectionFeedback() failed', err);
    return { error: 'Unable to get feedback' };
  }
}

export async function saveReflection(
  source: ReflectionSource,
  sourceId: string,
  reflection: string,
  goals: { text: string; skill_id: string | null }[],
): Promise<{ ok: true } | { error: string }> {
  try {
    const res = await apiFetch('/api/student/reflections', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ source_type: source, source_id: sourceId, reflection, goals }),
    });
    if (res.ok) return { ok: true };
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    return { error: json.error ?? 'Unable to save' };
  } catch (err) {
    console.error('saveReflection() failed', err);
    return { error: 'Unable to save' };
  }
}

export async function fetchStudentGoals(): Promise<StudentGoal[]> {
  try {
    const res = await apiFetch('/api/student/goals', { credentials: 'include' });
    const json = (await res.json()) as { goals?: StudentGoal[] };
    return res.ok ? (json.goals ?? []) : [];
  } catch (err) {
    console.error('fetchStudentGoals() failed', err);
    return [];
  }
}

export async function setGoalStatus(goalId: string, status: 'open' | 'met'): Promise<boolean> {
  try {
    const res = await apiFetch(`/api/student/goals/${goalId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ status }),
    });
    return res.ok;
  } catch (err) {
    console.error('setGoalStatus() failed', err);
    return false;
  }
}

export interface FacultyReflection {
  id: string;
  source_type: ReflectionSource;
  title: string;
  score: number | null;
  reflection: string;
  feedback_summary: string | null;
  updated_at: string;
  goals: { id: string; text: string; skill_id: string | null; status: 'open' | 'met'; met_at: string | null }[];
}

export async function fetchStudentReflections(studentId: string): Promise<{ enabled: boolean; reflections: FacultyReflection[] }> {
  try {
    const res = await apiFetch(`/api/faculty/students/${studentId}/reflections`, { credentials: 'include' });
    const json = (await res.json()) as { enabled?: boolean; reflections?: FacultyReflection[] };
    return res.ok ? { enabled: json.enabled ?? true, reflections: json.reflections ?? [] } : { enabled: true, reflections: [] };
  } catch (err) {
    console.error('fetchStudentReflections() failed', err);
    return { enabled: true, reflections: [] };
  }
}

// ─── Case presentations (056; by group since 093) ───────────────────────────

export type CaseSubmissionStatus = 'not_started' | 'draft' | 'submitted' | 'graded';

export interface CasePresentation {
  id: string;
  title: string;
  instructions: string;
  deadline: string | null;
  section_ids: string[];
  sections: { id: string; name: string }[];
  /** The groups that report it. */
  groups?: { id: string; name: string; section_name: string }[];
  /** The course it is for (070). */
  offering_id?: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface CasePresentationSummary extends CasePresentation {
  /** The course it was made for (070); null for none. */
  offering_id?: string | null;
  /** Students across its groups. */
  student_count?: number;
  /** Counted per group: a group hands in and is graded as one. */
  counts: {
    total: number;
    not_started: number;
    draft: number;
    submitted: number;
    graded: number;
    late: number;
  };
}

export interface CaseGroupMember {
  student_id: string;
  submission_id: string;
  name: string;
  picture_url: string | null;
  is_leader: boolean;
}

/** A group reporting a case: members, leader, its slides and its grade. */
export interface CaseGroup {
  id: string;
  presentation_id: string;
  team_id: string | null;
  name: string;
  section_name: string;
  leader_id: string | null;
  leader_name: string | null;
  status: CaseSubmissionStatus;
  file: { name: string; size: number | null; type: 'pdf' | 'pptx'; uploaded_by_name: string | null } | null;
  submitted_at: string | null;
  late: boolean;
  score: number | null;
  remarks: string;
  graded_at: string | null;
  members: CaseGroupMember[];
}

export type CaseLevel = 1 | 2 | 3 | 4;

export interface CaseCriterionInfo {
  key: string;
  label: string;
  weight: number;
  levels: Record<CaseLevel, string>;
}

export interface CaseGroupRating {
  criterion: string;
  level: CaseLevel;
  remarks: string;
}

export interface CaseGroupGradingData {
  group: CaseGroup;
  presentation: { id: string; title: string; instructions: string; deadline: string | null };
  /** Short-lived links to the slides; null before the leader uploads. */
  file_url: { url: string; embed: string; download: string } | null;
  ratings: CaseGroupRating[];
  criteria: CaseCriterionInfo[];
}

type CaseResult<T> = { data: T; error?: undefined } | { data?: undefined; error: string; missing?: string[] };

async function caseRequest<T>(url: string, init?: { method: string; body?: unknown }): Promise<CaseResult<T>> {
  try {
    const res = await apiFetch(url, {
      method: init?.method ?? 'GET',
      headers: init?.body === undefined ? undefined : { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const json = (await res.json().catch(() => ({}))) as T & { error?: string; missing?: string[] };
    if (!res.ok) return { error: json.error ?? 'Something went wrong', missing: json.missing };
    return { data: json };
  } catch (err) {
    console.error(`${init?.method ?? 'GET'} ${url} failed`, err);
    return { error: 'Something went wrong. Please try again.' };
  }
}

export const fetchCasePresentations = () =>
  caseRequest<{ presentations: CasePresentationSummary[] }>('/api/faculty/cases');

export const createCasePresentation = (input: {
  title: string;
  instructions: string;
  deadline: string | null;
  /** The groups that report it, each with the member who leads. */
  groups: { team_id: string; leader_id: string }[];
  /** The course it is made for (migration 070). */
  offering_id?: string;
}) => caseRequest<{ presentation: CasePresentation; student_count: number }>('/api/faculty/cases', { method: 'POST', body: input });

export const fetchCasePresentation = (id: string) =>
  caseRequest<{ presentation: CasePresentation & { can_manage: boolean }; groups: CaseGroup[] }>(`/api/faculty/cases/${id}`);

export const updateCasePresentation = (
  id: string,
  patch: Partial<{
    title: string;
    instructions: string;
    deadline: string | null;
    groups: { team_id: string; leader_id: string }[];
    /** A new leader per group id. */
    leaders: Record<string, string>;
  }>,
) =>
  caseRequest<{ ok: true; groups_added: number; students_added: number }>(`/api/faculty/cases/${id}`, {
    method: 'PATCH',
    body: patch,
  });

export const deleteCasePresentation = (id: string) =>
  caseRequest<{ ok: true }>(`/api/faculty/cases/${id}`, { method: 'DELETE' });

export const fetchCaseGroup = (groupId: string) =>
  caseRequest<CaseGroupGradingData>(`/api/faculty/cases/groups/${groupId}`);

export const gradeCaseGroup = (
  groupId: string,
  body: {
    ratings?: Record<string, CaseLevel | null>;
    rating_remarks?: Record<string, string>;
    remarks?: string;
    finalize?: boolean;
  },
) =>
  caseRequest<{ ok: true; ratings: CaseGroupRating[]; score: number; status: CaseSubmissionStatus }>(
    `/api/faculty/cases/groups/${groupId}`,
    { method: 'PUT', body },
  );

// ---------------------------------------------------------------------------
// Library (migration 061): study materials per Taylor's skill.
// ---------------------------------------------------------------------------

export type LibraryKind = 'video' | 'note' | 'pdf' | 'slides' | 'link';

export interface LibraryMaterial {
  id: string;
  skill_id: string;
  kind: LibraryKind;
  title: string;
  description: string;
  youtube_id: string | null;
  body_md: string | null;
  url: string | null;
  file_path: string | null;
  file_name: string | null;
  file_size: number | null;
  mime_type: string | null;
  /** The course it is for (075); null for none. */
  offering_id?: string | null;
  target_sections: string[] | null;
  status: 'draft' | 'published';
  published_at: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  author_name?: string;
  mine?: boolean;
  views?: number;
}

export interface LibrarySkill {
  id: string;
  chapter: number;
  chapterId: string;
  area: string;
  title: string;
}

export interface LibrarySuggestion {
  id: string;
  skill_id: string;
  youtube_id: string;
  title: string;
  channel: string;
}

/** What the add/edit form sends; the content field is the one its kind needs. */
export interface LibraryMaterialInput {
  /** The course it is for (075); an instructor picks one of theirs. */
  offering_id?: string | null;
  skill_id: string;
  kind: LibraryKind;
  title: string;
  description: string;
  youtube_url?: string;
  body_md?: string;
  url?: string;
  file_path?: string;
  file_name?: string;
  file_size?: number;
  mime_type?: string;
  target_sections: string[];
  publish?: boolean;
}

export const fetchLibrary = () =>
  caseRequest<{
    skills: LibrarySkill[];
    sections: Section[];
    materials: LibraryMaterial[];
    enabled: boolean;
    /** False until migration 075 lets materials belong to a course. */
    courses_ready?: boolean;
  }>('/api/faculty/library');

export const fetchLibraryMaterial = (id: string) =>
  caseRequest<{ material: LibraryMaterial; file: { direct: string; embed: string } | null }>(`/api/faculty/library/${id}`);

export const createLibraryMaterial = (input: LibraryMaterialInput) =>
  caseRequest<{ material: LibraryMaterial }>('/api/faculty/library', { method: 'POST', body: input });

export const updateLibraryMaterial = (id: string, input: Omit<LibraryMaterialInput, 'publish'>) =>
  caseRequest<{ material: LibraryMaterial }>(`/api/faculty/library/${id}`, { method: 'PATCH', body: input });

export const setLibraryMaterialStatus = (id: string, action: 'publish' | 'unpublish') =>
  caseRequest<{ material: LibraryMaterial }>(`/api/faculty/library/${id}`, { method: 'PATCH', body: { action } });

export const deleteLibraryMaterial = (id: string) =>
  caseRequest<{ ok: true }>(`/api/faculty/library/${id}`, { method: 'DELETE' });

export const fetchLibrarySuggestions = () =>
  caseRequest<{ suggestions: LibrarySuggestion[] }>('/api/faculty/library/suggestions');

export const publishLibrarySuggestion = (suggestionId: string, target_sections: string[], offeringId?: string | null) =>
  caseRequest<{ material: LibraryMaterial }>('/api/faculty/library/suggestions', {
    method: 'POST',
    body: { suggestionId, target_sections, ...(offeringId ? { offering_id: offeringId } : {}) },
  });

/**
 * Uploads a PDF or PowerPoint file for a material: asks the API for a one-time
 * Storage URL, then sends the file straight there, reporting progress (0–1).
 * Resolves to the stored path and file details the material is saved with.
 */
export async function uploadLibraryFile(
  file: File,
  onProgress: (fraction: number) => void,
): Promise<{ data: { kind: 'pdf' | 'slides'; file_path: string; file_name: string; file_size: number; mime_type: string } } | { error: string }> {
  const ticket = await caseRequest<{ kind: 'pdf' | 'slides'; path: string; uploadUrl: string }>(
    '/api/faculty/library/upload-url',
    { method: 'POST', body: { fileName: file.name, mime: file.type, size: file.size } },
  );
  if (ticket.error !== undefined) return { error: ticket.error };
  const { kind, path, uploadUrl } = ticket.data;

  const ok = await putToStorage(uploadUrl, file, onProgress);
  if (!ok) return { error: 'The upload failed. Check your connection and try again.' };
  onProgress(1);
  return { data: { kind, file_path: path, file_name: file.name, file_size: file.size, mime_type: file.type } };
}

/** Sends a file to a signed Storage URL. XMLHttpRequest, since only it reports upload progress. */
function putToStorage(uploadUrl: string, file: File, onProgress: (fraction: number) => void): Promise<boolean> {
  const form = new FormData();
  form.append('cacheControl', '3600');
  form.append('', file);
  return new Promise<boolean>((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUrl);
    xhr.setRequestHeader('x-upsert', 'false');
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => resolve(xhr.status >= 200 && xhr.status < 300);
    xhr.onerror = () => resolve(false);
    xhr.send(form);
  });
}

// ---------------------------------------------------------------------------
// Courses, terms and course assignments (migration 065)
// ---------------------------------------------------------------------------

export interface AcademicTerm {
  id: string;
  name: string;
  /** "2026-08-10" */
  starts_on: string;
  ends_on: string;
  offering_count: number;
}

export interface CourseSummary {
  id: string;
  code: string;
  title: string;
  description: string;
  skill_ids: string[];
  offering_count: number;
}

export interface CourseOfferingRow {
  id: string;
  course_id: string;
  term_id: string;
  faculty_id: string | null;
  faculty_name: string | null;
  /** has_group: whether the instructor supervises a group there, i.e. whether any students come from it. */
  sections: { id: string; name: string; has_group: boolean }[];
  student_count: number;
  requirement_count: number;
}

export interface DeanCourses {
  terms: AcademicTerm[];
  courses: CourseSummary[];
  offerings: CourseOfferingRow[];
  /** The lab courses of the curriculum in use (091), which Assign Course offers; null with none. */
  catalog?: CatalogCourse[] | null;
}

const courseRequest = caseRequest;

// ---------------------------------------------------------------------------
// The curriculum (migration 091)
// ---------------------------------------------------------------------------

export interface CurriculumSummary {
  id: string;
  name: string;
  is_active: boolean;
  source_name: string | null;
  has_source: boolean;
  created_at: string;
  course_count: number;
  total_units: number;
}

export interface CurriculumDetail {
  curriculum: Omit<CurriculumSummary, 'course_count' | 'total_units'> & { analysis: CurriculumAnalysis };
  courses: CurriculumCourseRow[];
}

export const fetchCurricula = () => caseRequest<{ curricula: CurriculumSummary[] }>('/api/admin/curricula');

export const fetchCurriculum = (id: string) => caseRequest<CurriculumDetail>(`/api/admin/curricula/${id}`);

export const createCurriculum = (name: string) =>
  caseRequest<{ curriculum: { id: string; name: string } }>('/api/admin/curricula', { method: 'POST', body: { name } });

export const updateCurriculum = (id: string, input: { name?: string; is_active?: boolean; dismiss_notes?: boolean }) =>
  caseRequest<{ success: true }>(`/api/admin/curricula/${id}`, { method: 'PATCH', body: input });

export const deleteCurriculum = (id: string) =>
  caseRequest<{ success: true }>(`/api/admin/curricula/${id}`, { method: 'DELETE' });

export const fetchCurriculumSourceUrl = (id: string) => caseRequest<{ url: string }>(`/api/admin/curricula/${id}/source`);

export const addCurriculumCourse = (curriculumId: string, input: CurriculumCourseInput) =>
  caseRequest<{ course: { id: string } }>(`/api/admin/curricula/${curriculumId}/courses`, { method: 'POST', body: input });

export const updateCurriculumCourse = (curriculumId: string, courseId: string, input: CurriculumCourseInput) =>
  caseRequest<{ success: true }>(`/api/admin/curricula/${curriculumId}/courses/${courseId}`, { method: 'PATCH', body: input });

export const deleteCurriculumCourse = (curriculumId: string, courseId: string) =>
  caseRequest<{ success: true }>(`/api/admin/curricula/${curriculumId}/courses/${courseId}`, { method: 'DELETE' });

export type CurriculumImportStage = 'uploading' | 'reading' | 'analyzing' | 'saving';

const IMPORT_PERCENT: Record<Exclude<CurriculumImportStage, 'uploading'>, number> = {
  reading: 35,
  analyzing: 40,
  saving: 97,
};

export type CurriculumImportOutcome = { curriculum_id: string; name: string; course_count: number } | { error: string };

/**
 * Uploads a curriculum PDF straight to Storage (a request through the API can't
 * carry a large scan), then asks the server to read it. Sending the file is the
 * first 30%, by bytes. The answer streams a stage at a time and ends in one
 * result or error; the wait on the AI has nothing to report, so the page eases
 * the bar along meanwhile.
 */
export async function importCurriculum(
  file: File,
  onProgress: (progress: { stage: CurriculumImportStage; percent: number }) => void,
): Promise<CurriculumImportOutcome> {
  let path = 'demo';
  // A demo has no Storage to upload to, and its route reads a sample instead.
  if (!isDemo()) {
    const ticket = await caseRequest<{ path: string; uploadUrl: string }>('/api/admin/curricula/upload-url', {
      method: 'POST',
      body: { fileName: file.name, size: file.size },
    });
    if (ticket.error !== undefined) return { error: ticket.error };
    path = ticket.data.path;
    onProgress({ stage: 'uploading', percent: 0 });
    const ok = await putToStorage(ticket.data.uploadUrl, file, (fraction) =>
      onProgress({ stage: 'uploading', percent: Math.round(fraction * 30) }),
    );
    if (!ok) return { error: 'The upload failed. Check your connection and try again.' };
  }

  try {
    const res = await apiFetch('/api/admin/curricula/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ path, file_name: file.name }),
    });
    if (!res.ok || !res.body) {
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      return { error: json.error || `Request failed (${res.status})` };
    }
    let outcome: CurriculumImportOutcome = { error: 'That curriculum could not be read' };
    for await (const line of readNdjson(res.body)) {
      const event = line as
        | { type: 'progress'; stage: keyof typeof IMPORT_PERCENT }
        | { type: 'result'; curriculum_id: string; name: string; course_count: number }
        | { type: 'error'; error: string };
      if (event.type === 'progress') {
        onProgress({ stage: event.stage, percent: IMPORT_PERCENT[event.stage] });
      } else if (event.type === 'result') {
        outcome = { curriculum_id: event.curriculum_id, name: event.name, course_count: event.course_count };
      } else if (event.type === 'error') {
        outcome = { error: event.error };
      }
    }
    return outcome;
  } catch (err) {
    console.error('Curriculum import failed', err);
    return { error: 'The connection dropped while reading that PDF. Check whether it was saved, then try again.' };
  }
}

export const fetchDeanCourses = () => courseRequest<DeanCourses>('/api/admin/courses');

export const createCourse = (input: { code: string; title: string; description: string }) =>
  courseRequest<{ course: CourseSummary }>('/api/admin/courses', { method: 'POST', body: input });

export const updateCourse = (id: string, input: { code: string; title: string; description: string }) =>
  courseRequest<{ course: Omit<CourseSummary, 'skill_ids' | 'offering_count'> }>(`/api/admin/courses/${id}`, {
    method: 'PATCH',
    body: input,
  });

export const fetchCourseImpact = (id: string) =>
  courseRequest<{ offering_count: number; requirement_count: number; check_count: number }>(`/api/admin/courses/${id}`);

export const deleteCourse = (id: string) =>
  courseRequest<{ success: true }>(`/api/admin/courses/${id}`, { method: 'DELETE' });

export const saveDeanCourseSkills = (id: string, skillIds: string[], aiSkillIds: string[]) =>
  courseRequest<{ skill_ids: string[] }>(`/api/admin/courses/${id}/skills`, {
    method: 'PUT',
    body: { skill_ids: skillIds, ai_skill_ids: aiSkillIds },
  });

export const suggestDeanCourseSkills = (id: string) =>
  courseRequest<{ suggestions: SkillSuggestion[]; source: 'ai' | 'keywords' }>(`/api/admin/courses/${id}/skills/suggest`, {
    method: 'POST',
  });

export const createTerm = (input: { name: string; starts_on: string; ends_on: string }) =>
  courseRequest<{ term: AcademicTerm }>('/api/admin/terms', { method: 'POST', body: input });

export const updateTerm = (id: string, input: { name: string; starts_on: string; ends_on: string }) =>
  courseRequest<{ term: Omit<AcademicTerm, 'offering_count'> }>(`/api/admin/terms/${id}`, { method: 'PATCH', body: input });

export const fetchTermImpact = (id: string) =>
  courseRequest<{ offering_count: number; requirement_count: number }>(`/api/admin/terms/${id}`);

export const deleteTerm = (id: string) => courseRequest<{ success: true }>(`/api/admin/terms/${id}`, { method: 'DELETE' });

export const createCourseOffering = (input: {
  course_id: string;
  term_id: string;
  faculty_id: string;
  section_ids: string[];
}) =>
  courseRequest<{ offering: CourseOfferingRow; warnings: string[] }>('/api/admin/course-offerings', {
    method: 'POST',
    body: input,
  });

export const updateCourseOffering = (id: string, input: { faculty_id: string; section_ids: string[] }) =>
  courseRequest<{ offering: Omit<CourseOfferingRow, 'requirement_count'>; warnings: string[] }>(
    `/api/admin/course-offerings/${id}`,
    { method: 'PATCH', body: input },
  );

export const fetchOfferingImpact = (id: string) =>
  courseRequest<{ requirement_count: number; check_count: number }>(`/api/admin/course-offerings/${id}`);

export const deleteCourseOffering = (id: string) =>
  courseRequest<{ success: true }>(`/api/admin/course-offerings/${id}`, { method: 'DELETE' });

// --- Instructor side ---

export interface CourseRequirement extends RequirementRow {
  /** What the item asks for, in words (requirementLabel). */
  label: string;
  /** The linked activity was deleted after the item was made. */
  removed: boolean;
  /** The linked activity's own title; null on items with no activity. */
  activity_title?: string | null;
  /** Its number in the course, as its own list page numbers it ("Quiz #5"). */
  activity_number?: number | null;
  /** A Return Demonstration's skills (072), for the Skills tab; empty on other items. */
  skill_ids?: string[];
}

export interface CourseTermRef {
  id: string;
  name: string;
  starts_on: string;
  ends_on: string;
}

export interface FacultyCourseSummary {
  id: string;
  course: { id: string; code: string; title: string };
  term: CourseTermRef;
  sections: { id: string; name: string; has_group: boolean }[];
  student_count: number;
  requirement_count: number;
  /** Running terms only: how far the roster has got (offeringSummary). */
  progress: OfferingSummary | null;
}

export interface FacultyCourseDetail {
  offering: {
    id: string;
    course: { id: string; code: string; title: string; description: string };
    term: CourseTermRef;
    status: TermStatus;
    /** The term has ended: items can't change, ticks still can. */
    locked: boolean;
    sections: { id: string; name: string; has_group: boolean }[];
    student_count: number;
  };
  requirements: CourseRequirement[];
  skill_ids: string[];
  /** The grading split (067), or null when none is set up. */
  grading: GradingSplit | null;
  /** False until migration 067 is applied. */
  grading_ready: boolean;
}

export interface CourseActivities {
  scenarios: { id: string; title: string; completed_before_term: number }[];
  quizzes: { id: string; title: string }[];
  presentations: { id: string; title: string }[];
}

export const fetchMyCourses = () => courseRequest<{ offerings: FacultyCourseSummary[] }>('/api/faculty/courses');

export const fetchFacultyCourse = (id: string) => courseRequest<FacultyCourseDetail>(`/api/faculty/courses/${id}`);

export const fetchCourseActivities = (id: string) => courseRequest<CourseActivities>(`/api/faculty/courses/${id}/activities`);

/** A checklist item's fields, with where it counts in the grading split (null: not counted; absent: unchanged). */
export type RequirementSave = RequirementInput & { grade_leaf_id?: string | null };

export const addRequirement = (offeringId: string, input: RequirementSave) =>
  courseRequest<{ requirement: CourseRequirement }>(`/api/faculty/courses/${offeringId}/requirements`, {
    method: 'POST',
    body: input,
  });

export const updateRequirement = (offeringId: string, requirementId: string, input: RequirementSave) =>
  courseRequest<{ requirement: CourseRequirement }>(`/api/faculty/courses/${offeringId}/requirements/${requirementId}`, {
    method: 'PATCH',
    body: input,
  });

export const deleteRequirement = (offeringId: string, requirementId: string) =>
  courseRequest<{ success: true }>(`/api/faculty/courses/${offeringId}/requirements/${requirementId}`, { method: 'DELETE' });

/**
 * Replace the course's grading split (null clears it). `base` is
 * gradingSignature() of the split the edits started from: a 409 means it
 * changed since.
 */
export const saveCourseGrading = (offeringId: string, grading: GradingSplit | null, base: string) =>
  courseRequest<{ grading: GradingSplit | null }>(`/api/faculty/courses/${offeringId}/grading`, {
    method: 'PUT',
    body: { parts: grading?.parts ?? [], base },
  });

export const reorderRequirements = (offeringId: string, ids: string[]) =>
  courseRequest<{ ids: string[] }>(`/api/faculty/courses/${offeringId}/requirements/order`, { method: 'PUT', body: { ids } });

export const saveCourseSkills = (offeringId: string, skillIds: string[], aiSkillIds: string[]) =>
  courseRequest<{ skill_ids: string[] }>(`/api/faculty/courses/${offeringId}/skills`, {
    method: 'PUT',
    body: { skill_ids: skillIds, ai_skill_ids: aiSkillIds },
  });

export const suggestCourseSkills = (offeringId: string) =>
  courseRequest<{ suggestions: SkillSuggestion[]; source: 'ai' | 'keywords' }>(`/api/faculty/courses/${offeringId}/skills/suggest`, {
    method: 'POST',
  });

export interface StudentProgressRow {
  id: string;
  name: string;
  picture_url: string | null;
  sex: 'male' | 'female' | null;
  section_id: string;
  /** Null for a student in no clinical group. */
  team_id: string | null;
  /** "BSN 1101 · Group A" */
  group_label: string;
  /** In the instructor's group, in a section they supervise no group in, or added by hand. */
  source?: 'group' | 'section' | 'added';
  done: number;
  total: number;
}

/** A student the instructor could add to a course by hand. */
export interface AddableStudent {
  id: string;
  name: string;
  email: string;
  section: string | null;
  on_roster: boolean;
}

/** A student on a course's roster, with the section and group they're handled in. */
export interface CourseRosterStudent {
  id: string;
  name: string;
  email: string;
  picture_url: string | null;
  section: string;
  section_id: string;
  /** The group's name, or "No group". */
  group: string;
  team_id: string | null;
  source: 'group' | 'section' | 'added';
}

/** Who already has a quiz, and by when (the Assign dialog shows it per group). */
export const fetchQuizAssignments = (assessmentId: string) =>
  courseRequest<{ assignments: { student_id: string; deadline: string | null }[] }>(
    `/api/faculty/assessments/${assessmentId}/assign`,
  );

/** The instructor's students for one course, by section then group. */
export const fetchCourseRoster = (offeringId: string) =>
  courseRequest<{ students: CourseRosterStudent[] }>(`/api/faculty/courses/${offeringId}/roster`);

export const searchCourseStudents = (offeringId: string, q: string) =>
  courseRequest<{ students: AddableStudent[] }>(
    `/api/faculty/courses/${offeringId}/students?q=${encodeURIComponent(q)}`,
  );

export const addCourseStudent = (offeringId: string, studentId: string) =>
  courseRequest<{ success: true }>(`/api/faculty/courses/${offeringId}/students`, {
    method: 'POST',
    body: { student_id: studentId },
  });

/** One student on a course assignment's roster, as the Dean's Courses page lists them. */
export interface OfferingRosterStudent {
  id: string;
  name: string;
  email: string;
  section: string;
  group: string;
  source: 'group' | 'section' | 'added';
}

/** The Dean: the students on one course assignment (its instructor's roster for it). */
export const fetchOfferingStudents = (offeringId: string) =>
  courseRequest<{ students: OfferingRosterStudent[] }>(`/api/admin/course-offerings/${offeringId}/students`);

/** The Dean: their students who could be added to a course assignment. */
export const searchOfferingStudents = (offeringId: string, q: string) =>
  courseRequest<{ students: AddableStudent[] }>(
    `/api/admin/course-offerings/${offeringId}/students?q=${encodeURIComponent(q)}`,
  );

/** The Dean: add a student to a course assignment's roster by hand. */
export const addOfferingStudent = (offeringId: string, studentId: string) =>
  courseRequest<{ success: true }>(`/api/admin/course-offerings/${offeringId}/students`, {
    method: 'POST',
    body: { student_id: studentId },
  });

export const removeCourseStudent = (offeringId: string, studentId: string) =>
  courseRequest<{ success: true }>(`/api/faculty/courses/${offeringId}/students/${studentId}`, { method: 'DELETE' });

/** A section an instructor can teach their course in. */
export interface CourseSectionChoice {
  id: string;
  name: string;
  /** The course is in this section now. */
  on_course: boolean;
  /** The instructor's own groups there; none means the whole section joins the roster. */
  groups: string[];
  /** Of the course's year level; false only for one already on the course from before the rule. */
  fits?: boolean;
}

export const fetchCourseSectionChoices = (offeringId: string) =>
  courseRequest<{ sections: CourseSectionChoice[]; course_year?: number | null }>(
    `/api/faculty/courses/${offeringId}/sections`,
  );

export const saveCourseSections = (offeringId: string, sectionIds: string[]) =>
  courseRequest<{ success: true; student_count: number }>(`/api/faculty/courses/${offeringId}/sections`, {
    method: 'PUT',
    body: { section_ids: sectionIds },
  });

export interface CourseProgress {
  offering: {
    id: string;
    course: { id: string; code: string; title: string };
    term: CourseTermRef;
    status: TermStatus;
  };
  requirements: CourseRequirement[];
  students: StudentProgressRow[];
  /** student id → requirement id → progress */
  progress: Record<string, Record<string, ItemProgress>>;
  /** requirement id → students who met it */
  totals: Record<string, number>;
  grading: GradingSplit | null;
  grading_ready: boolean;
}

export interface StudentCourseRequirements {
  courses: {
    offering: CourseProgress['offering'];
    requirements: CourseRequirement[];
    progress: Record<string, ItemProgress>;
    done: number;
    total: number;
  }[];
}

export const fetchCourseProgress = (offeringId: string) =>
  courseRequest<CourseProgress>(`/api/faculty/courses/${offeringId}/progress`);

/** One course on Analytics' "Performance per Course": its class average grade so far. */
export interface CoursePerformance {
  /** The course assignment (offering) id, for linking to its page. */
  id: string;
  course: { code: string; title: string };
  term: Omit<CourseTermRef, 'id'>;
  /** Who teaches it; on a Dean's list only. */
  instructor?: string | null;
  /** On the roster, in the sections picked. */
  students: number;
  /** Of those, the ones with a grade so far. */
  graded: number;
  /** Their mean grade, to one decimal; null with nobody graded yet. */
  average: number | null;
}

/**
 * The course assignments whose term overlaps the range, counting only
 * students of the picked sections: an instructor's own, or every one of a
 * Dean's courses.
 */
export const fetchCoursePerformance = (filters: AnalyticsFilters = {}) => {
  const params = new URLSearchParams();
  if (filters.sectionIds?.length) params.set('section_ids', filters.sectionIds.join(','));
  if (filters.from) params.set('from', filters.from);
  if (filters.to) params.set('to', filters.to);
  if (filters.courseId) params.set('offering_id', filters.courseId);
  const query = params.toString();
  return courseRequest<{ courses: CoursePerformance[] }>(`/api/analytics/courses${query ? `?${query}` : ''}`);
};

/** Tick or untick one student on one item; on an automatic item a tick needs a note. */
export const setRequirementCheck = (
  offeringId: string,
  requirementId: string,
  input: { student_id: string; checked: boolean; note?: string },
) =>
  courseRequest<{ progress: ItemProgress }>(`/api/faculty/courses/${offeringId}/requirements/${requirementId}/checks`, {
    method: 'POST',
    body: input,
  });

/**
 * Enter the score a student earned on work the app has no grade for (066):
 * the student's one score on an item, or one more piece of work on a count.
 */
export const addRequirementScore = (
  offeringId: string,
  requirementId: string,
  input: { student_id: string; score: number; note?: string },
) =>
  courseRequest<{ progress: ItemProgress }>(`/api/faculty/courses/${offeringId}/requirements/${requirementId}/scores`, {
    method: 'POST',
    body: input,
  });

export const removeRequirementScore = (offeringId: string, requirementId: string, scoreId: string) =>
  courseRequest<{ progress: ItemProgress }>(`/api/faculty/courses/${offeringId}/requirements/${requirementId}/scores/${scoreId}`, {
    method: 'DELETE',
  });

export const fetchStudentRequirements = (studentId: string) =>
  courseRequest<StudentCourseRequirements>(`/api/faculty/students/${studentId}/requirements`);
