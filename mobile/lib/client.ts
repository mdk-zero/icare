/**
 * HTTP core for the iCARE++ mobile app (Phase 5.1/5.3).
 *
 * - Bearer-token auth against the web app's API routes (the login route
 *   returns `sessionToken`; web `readSession()` accepts it as a bearer).
 * - Token storage: expo-secure-store on device, AsyncStorage on web.
 * - Read caching: successful GETs are cached; when the network is down the
 *   cached copy is served and marked stale (manuscript low-connectivity
 *   commitment).
 * - Write outbox: vitals/EHR writes made offline queue up and sync in order
 *   when connectivity returns. Server wins on rejection: a 4xx drops the
 *   queued item and surfaces the reason instead of retrying forever.
 * - Connectivity: inferred from request outcomes and topped up by a heartbeat
 *   probe, so an idle screen still notices the network coming and going.
 */

import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { AppState, AppStateStatus, Platform } from "react-native";

// Android emulators reach the host machine at 10.0.2.2, not localhost.
// Physical devices still need EXPO_PUBLIC_API_URL set to the host's LAN IP.
// The student web app (scripts/publish-web.mjs) is built without one and is
// served by the web portal itself, so it calls the site it was loaded from.
const DEFAULT_API_URL =
  Platform.OS === "web" && typeof window !== "undefined"
    ? window.location.origin
    : Platform.OS === "android"
      ? "http://10.0.2.2:3000"
      : "http://localhost:3000";

// `||` not `??`: an EXPO_PUBLIC_API_URL left empty in .env would otherwise
// override the platform default with "" and every request would fail.
export const API_URL = (process.env.EXPO_PUBLIC_API_URL || DEFAULT_API_URL).replace(/\/$/, "");

const TOKEN_KEY = "icare_session_token";
const CACHE_PREFIX = "@icare_cache:";
const OUTBOX_KEY = "@icare_outbox";

// ---------------------------------------------------------------
// Token storage
// ---------------------------------------------------------------

/**
 * "Remember me" unchecked: the token still needs to work for the rest of
 * this JS session, but must not survive an app restart. Since a cold start
 * wipes JS memory anyway, keeping it in a plain module variable instead of
 * SecureStore/AsyncStorage is exactly "forget on relaunch" with no extra
 * bookkeeping.
 */
let memoryToken: string | null = null;

async function getPersistedToken(): Promise<string | null> {
  if (Platform.OS === "web") return AsyncStorage.getItem(TOKEN_KEY);
  return SecureStore.getItemAsync(TOKEN_KEY);
}

async function setPersistedToken(token: string): Promise<void> {
  if (Platform.OS === "web") return AsyncStorage.setItem(TOKEN_KEY, token);
  return SecureStore.setItemAsync(TOKEN_KEY, token);
}

async function clearPersistedToken(): Promise<void> {
  if (Platform.OS === "web") return AsyncStorage.removeItem(TOKEN_KEY);
  return SecureStore.deleteItemAsync(TOKEN_KEY);
}

export async function getToken(): Promise<string | null> {
  if (memoryToken) return memoryToken;
  return getPersistedToken();
}

/**
 * `remember` controls whether the token survives an app restart.
 * Defaults to true so existing callers (session refresh, etc.) keep the
 * prior persisted-by-default behavior.
 */
export async function setToken(token: string, remember: boolean = true): Promise<void> {
  if (remember) {
    memoryToken = null;
    return setPersistedToken(token);
  }
  // An explicit "don't remember me" must win even if a previous session on
  // this device left a persisted token behind.
  memoryToken = token;
  await clearPersistedToken();
}

/**
 * Swaps in a re-issued token (after a password change the server signs out
 * every older token), keeping whichever "remember me" choice the old one had.
 */
export async function replaceToken(token: string): Promise<void> {
  if (memoryToken) {
    memoryToken = token;
    return;
  }
  // Signed out while the request was in flight: stay signed out.
  if (!(await getPersistedToken())) return;
  return setPersistedToken(token);
}

export async function clearToken(): Promise<void> {
  memoryToken = null;
  return clearPersistedToken();
}

// ---------------------------------------------------------------
// Connectivity (inferred from request outcomes; no NetInfo dependency)
// ---------------------------------------------------------------

let online = true;
/** When the server last answered anything — a real request or a heartbeat. */
let lastContactAt = 0;
const connectivityListeners = new Set<(online: boolean) => void>();

function setOnline(value: boolean) {
  if (value) lastContactAt = Date.now();
  if (online === value) return;
  online = value;
  for (const listener of connectivityListeners) listener(value);
}

export function isOnline(): boolean {
  return online;
}

export function subscribeConnectivity(listener: (online: boolean) => void): () => void {
  connectivityListeners.add(listener);
  return () => {
    connectivityListeners.delete(listener);
  };
}

// ---------------------------------------------------------------
// Connectivity heartbeat
// ---------------------------------------------------------------

// Lazy while online (an active screen's own requests already prove
// reachability), brisk while offline so a reconnect surfaces in seconds
// rather than whenever the student next taps something.
const HEARTBEAT_ONLINE_MS = 30_000;
const HEARTBEAT_OFFLINE_MS = 4_000;
const PROBE_TIMEOUT_MS = 8_000;

let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
let probeInFlight = false;
let monitorRunning = false;
let monitorUnsubscribe: (() => void) | null = null;
let appStateSubscription: { remove: () => void } | null = null;

/**
 * One reachability check against /api/health. Any HTTP response proves the
 * network path is open, so the status code is irrelevant — only a thrown
 * fetch (no route, DNS failure, refused connection) or a timeout is offline.
 */
export async function probeConnectivity(): Promise<boolean> {
  if (probeInFlight) return online;
  probeInFlight = true;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    await fetch(`${API_URL}/api/health`, { method: "HEAD", signal: controller.signal });
    setOnline(true);
    return true;
  } catch {
    setOnline(false);
    return false;
  } finally {
    clearTimeout(timer);
    probeInFlight = false;
  }
}

function scheduleHeartbeat() {
  if (heartbeatTimer) clearTimeout(heartbeatTimer);
  if (!monitorRunning) return;
  heartbeatTimer = setTimeout(
    () => void runHeartbeat(),
    online ? HEARTBEAT_ONLINE_MS : HEARTBEAT_OFFLINE_MS,
  );
}

async function runHeartbeat() {
  heartbeatTimer = null;
  // A request that just succeeded on its own is proof enough; don't spend a
  // probe re-asking what the app already learned this cycle.
  if (!online || Date.now() - lastContactAt >= HEARTBEAT_ONLINE_MS) {
    await probeConnectivity();
  }
  scheduleHeartbeat();
}

/**
 * Starts the reachability heartbeat and returns its stop function.
 *
 * Connectivity used to be inferred only from requests the student happened to
 * make, so losing the network on an idle screen still looked online until the
 * next tap — and a reconnect went unnoticed until then too. Mounted once at
 * the app root; safe to call repeatedly.
 */
export function startConnectivityMonitor(): () => void {
  if (monitorRunning) return stopConnectivityMonitor;
  monitorRunning = true;

  monitorUnsubscribe = subscribeConnectivity((value) => {
    // Reconnecting is the moment queued clinical writes should go out; the
    // outbox otherwise waited for a relaunch or a manual "Sync now".
    if (value) flushOutbox().catch(() => {});
    // Re-arm at the cadence the new state calls for.
    scheduleHeartbeat();
  });

  // The OS freezes timers in the background, so the state on the way back in
  // is whatever it was on the way out — re-check immediately rather than
  // showing a stale banner over the first screen the student sees.
  appStateSubscription = AppState.addEventListener("change", (status: AppStateStatus) => {
    if (status === "active") {
      void probeConnectivity().then(() => scheduleHeartbeat());
    } else if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
  });

  void probeConnectivity().then(() => scheduleHeartbeat());
  return stopConnectivityMonitor;
}

export function stopConnectivityMonitor(): void {
  monitorRunning = false;
  if (heartbeatTimer) {
    clearTimeout(heartbeatTimer);
    heartbeatTimer = null;
  }
  monitorUnsubscribe?.();
  monitorUnsubscribe = null;
  appStateSubscription?.remove();
  appStateSubscription = null;
}

// ---------------------------------------------------------------
// Requests
// ---------------------------------------------------------------

export class ApiError extends Error {
  status: number;
  /** The parsed JSON error body, for routes that answer with more than a message. */
  body: unknown;
  /** status 0 = network unreachable (candidate for the offline outbox) */
  constructor(message: string, status: number, body: unknown = null) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export function isNetworkError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 0;
}

interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  auth?: boolean;
}

/**
 * Hosts that silently drop packets (wrong LAN IP, firewall, device on a
 * different network) leave fetch hanging forever; abort so callers fail
 * into their offline/error paths instead of spinning indefinitely.
 */
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Called when a signed-in request comes back 401: the session may have been
 * revoked (a password or role change elsewhere). hooks/useAuth.tsx confirms
 * with the server before signing out, since a request that raced a token
 * swap can 401 while the new token is fine.
 */
let unauthorizedListener: (() => void) | null = null;

/**
 * Password changes in flight. Each one revokes this device's token on the
 * server before its response brings the replacement, so a 401 meanwhile is
 * expected and must not sign the user out.
 */
let tokenSwapsInFlight = 0;

export function isTokenSwapInFlight(): boolean {
  return tokenSwapsInFlight > 0;
}

export async function duringTokenSwap<T>(run: () => Promise<T>): Promise<T> {
  tokenSwapsInFlight += 1;
  try {
    return await run();
  } finally {
    tokenSwapsInFlight -= 1;
  }
}

export function onUnauthorized(listener: (() => void) | null): void {
  unauthorizedListener = listener;
}

export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = "GET", body, auth = true } = options;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (auth) {
    const token = await getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${API_URL}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
  } catch {
    setOnline(false);
    throw new ApiError(controller.signal.aborted ? "Request timed out" : "Network unreachable", 0);
  } finally {
    clearTimeout(timer);
  }
  setOnline(true);
  if (response.status === 401 && headers.Authorization && path !== "/api/auth/session") {
    unauthorizedListener?.();
  }
  return parseResponse<T>(response);
}

async function parseResponse<T>(response: Response): Promise<T> {
  let json: unknown = null;
  try {
    json = await response.json();
  } catch {
    // non-JSON response body; fall through with null
  }

  if (!response.ok) {
    const message =
      json && typeof json === "object" && typeof (json as { error?: unknown }).error === "string"
        ? (json as { error: string }).error
        : `Request failed (${response.status})`;
    throw new ApiError(message, response.status, json);
  }
  return json as T;
}

/**
 * Adds a local image to a multipart form. React Native's FormData takes the
 * file as a {uri,name,type} object and reads it itself; a browser needs the
 * bytes, so on the web the picker's blob: or data: URL is read first.
 */
export async function appendFile(
  form: FormData,
  field: string,
  file: { uri: string; name: string; type: string },
): Promise<void> {
  if (Platform.OS === "web") {
    const blob = await (await fetch(file.uri)).blob();
    form.append(field, new File([blob], file.name, { type: file.type }));
    return;
  }
  // The DOM typings only know about Blob, hence the cast.
  form.append(field, file as unknown as Blob);
}

/** A photo over a slow campus connection needs more room than a JSON call. */
const UPLOAD_TIMEOUT_MS = 60_000;

/**
 * Multipart POST — the one thing the JSON `api()` above cannot carry.
 *
 * Content-Type is deliberately left unset: fetch has to generate the multipart
 * boundary itself, and naming the type without one yields a body the server
 * cannot parse.
 */
export async function apiUpload<T>(path: string, form: FormData): Promise<T> {
  const headers: Record<string, string> = {};
  const token = await getToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${API_URL}${path}`, {
      method: "POST",
      headers,
      body: form,
      signal: controller.signal,
    });
  } catch {
    setOnline(false);
    throw new ApiError(controller.signal.aborted ? "Upload timed out" : "Network unreachable", 0);
  } finally {
    clearTimeout(timer);
  }
  setOnline(true);
  return parseResponse<T>(response);
}

// ---------------------------------------------------------------
// Cached reads
// ---------------------------------------------------------------

export interface CachedResult<T> {
  data: T;
  fromCache: boolean;
  cachedAt: string | null;
}

export async function cachedGet<T>(path: string): Promise<CachedResult<T>> {
  const cacheKey = CACHE_PREFIX + path;
  try {
    const data = await api<T>(path);
    AsyncStorage.setItem(
      cacheKey,
      JSON.stringify({ data, cachedAt: new Date().toISOString() }),
    ).catch(() => {});
    return { data, fromCache: false, cachedAt: null };
  } catch (err) {
    if (!isNetworkError(err)) throw err;
    const raw = await AsyncStorage.getItem(cacheKey);
    if (!raw) throw err;
    const parsed = JSON.parse(raw) as { data: T; cachedAt: string };
    return { data: parsed.data, fromCache: true, cachedAt: parsed.cachedAt };
  }
}

// ---------------------------------------------------------------
// Offline write outbox
// ---------------------------------------------------------------

export interface OutboxItem {
  id: string;
  label: string;
  path: string;
  method: "POST" | "PATCH";
  body: unknown;
  createdAt: string;
  /** Who queued it; absent on items queued before owners were recorded. */
  ownerId?: string;
}

/**
 * The account the current token belongs to, read from the token itself: that
 * is the account a request is actually sent as. Not verified — the server
 * does that — only used to keep one account's queued writes from going out
 * under another's token.
 */
async function tokenUserId(): Promise<string | null> {
  const token = await getToken();
  const payload = token?.split(".")[1];
  if (!payload) return null;
  try {
    const b64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const json = globalThis.atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    const uid = (JSON.parse(json) as { uid?: unknown }).uid;
    return typeof uid === "string" ? uid : null;
  } catch {
    return null;
  }
}

export async function getOutbox(): Promise<OutboxItem[]> {
  const raw = await AsyncStorage.getItem(OUTBOX_KEY);
  return raw ? (JSON.parse(raw) as OutboxItem[]) : [];
}

async function saveOutbox(items: OutboxItem[]): Promise<void> {
  await AsyncStorage.setItem(OUTBOX_KEY, JSON.stringify(items));
}

export async function enqueueWrite(
  item: Omit<OutboxItem, "id" | "createdAt">,
): Promise<OutboxItem> {
  const queued: OutboxItem = {
    ...item,
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: new Date().toISOString(),
    ownerId: (await tokenUserId()) ?? undefined,
  };
  const outbox = await getOutbox();
  outbox.push(queued);
  await saveOutbox(outbox);
  return queued;
}

export interface FlushResult {
  sent: number;
  remaining: number;
  /** Items the server rejected (4xx) — dropped, with the reason. */
  rejected: { label: string; error: string }[];
}

/**
 * Send queued writes in order. Stops at the first network failure (still
 * offline), when signed out, and at a 401 (the session was revoked or
 * expired: the writes wait for their owner to sign back in). Other
 * server-rejected items are dropped so one bad entry can't block the queue.
 * So are items queued under a different account than the current token's:
 * they must never be sent as someone else, and their labels are not shown.
 */
export async function flushOutbox(): Promise<FlushResult> {
  const outbox = await getOutbox();
  const rejected: FlushResult["rejected"] = [];
  let sent = 0;

  while (outbox.length > 0) {
    const item = outbox[0];
    // Checked per item: the token can change between sends (a sign-in).
    const currentUserId = await tokenUserId();
    if (!currentUserId) break;
    if (item.ownerId && item.ownerId !== currentUserId) {
      rejected.push({ label: "A change saved under another account", error: "Discarded" });
      outbox.shift();
      continue;
    }
    try {
      await api(item.path, { method: item.method, body: item.body });
      sent += 1;
      outbox.shift();
    } catch (err) {
      if (isNetworkError(err)) break;
      if (err instanceof ApiError && err.status === 401) break;
      rejected.push({
        label: item.label,
        error: err instanceof Error ? err.message : "Rejected by server",
      });
      outbox.shift();
    }
  }

  await saveOutbox(outbox);
  return { sent, remaining: outbox.length, rejected };
}

/** Drops one path's offline copy, for data the student asked to have deleted. */
export async function forgetCached(path: string): Promise<void> {
  await AsyncStorage.removeItem(CACHE_PREFIX + path);
}

export async function clearCache(): Promise<void> {
  const keys = await AsyncStorage.getAllKeys();
  await AsyncStorage.multiRemove(keys.filter((k) => k.startsWith(CACHE_PREFIX)));
}
