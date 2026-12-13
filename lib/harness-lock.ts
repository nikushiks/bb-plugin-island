import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { IslandInteraction } from "./interactions.ts";
import { resolveActionGrantHelper, resolveUnlockHelper, SYSTEM_PATH } from "./helper.ts";

export const HARNESS_REQUEST_PREFIX = "harness-lock:";
export const ACTION_GATE_REQUEST_PREFIX = "action-gate:";
export const ACTION_GRANT_TTL_MIN = 15;
export const MAX_ACTION_REQUESTS = 20;
export const ACTION_CLASSES = ["db_write", "chat_send", "paid_run"] as const;
export type ActionClass = typeof ACTION_CLASSES[number];
export const ACTION_CLASS_BADGE: Record<ActionClass, string> = {
  db_write: "DB WRITE",
  chat_send: "CHAT SEND",
  paid_run: "PAID RUN",
};
export const DEFAULT_REQUESTS_PATH = join(homedir(), ".bb/harness-lock-requests.json");
export const DEFAULT_ALLOWLIST_PATH = "/etc/zinit-harness-allowlist.json";
export const DEFAULT_CLI_PATH = "/Users/nika/Code/agent-kit/bin/harness-lock";
export const REQUEST_TTL_MS = 30 * 60 * 1000;

const thread = z.string().regex(/^thr_[a-z0-9]{1,64}$/);
const hex32 = z.string().regex(/^[0-9a-f]{32}$/);
const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
// The hook writes `harness-lock:<root>:<Date.now()>`; the root helper accepts at most 16 digits.
const REQUEST_ID = /^harness-lock:(thr_[a-z0-9]{1,64}):\d{1,16}$/;
const ACTION_REQUEST_ID = /^action-gate:(thr_[a-z0-9]{1,64}):\d{1,16}$/;
export function isRequestOf(threadId: string, requestId: unknown): requestId is string {
  return typeof requestId === "string" && REQUEST_ID.exec(requestId)?.[1] === threadId;
}
export function isActionRequestOf(threadId: string, requestId: unknown): requestId is string {
  return typeof requestId === "string" && ACTION_REQUEST_ID.exec(requestId)?.[1] === threadId;
}
const request = z.object({
  id: z.string().max(256),
  threadId: thread,
  sourceThreadId: thread.optional(),
  tool: z.string(),
  summary: z.string(),
  createdAtMs: z.number().int().nonnegative(),
});
export type HarnessLockRequest = z.infer<typeof request>;
const actionRequest = z.object({
  id: z.string().regex(ACTION_REQUEST_ID),
  kind: z.literal("action_gate"),
  threadId: thread,
  sourceThreadId: thread,
  actionClass: z.enum(ACTION_CLASSES),
  actionKey: hex32,
  tool: z.string(),
  summary: z.string(),
  proofSummary: z.string().optional(),
  proofSha: hex64.optional(),
  createdAtMs: z.number().int().nonnegative(),
});
export type ActionGateRequest = z.infer<typeof actionRequest>;
export interface HarnessPaths {
  requestsPath?: string;
  allowlistPath?: string;
}
export interface HarnessDeps extends HarnessPaths {
  cliPath?: string;
  /** The installed root helper or null; tests pin it, production checks /usr/local/libexec. */
  resolveHelper?: () => string | null;
  /** The installed v2 root helper supporting `grant-action`, or null while reinstall is pending. */
  resolveActionHelper?: () => string | null;
  /** Runs the admin prompt. `program` is the helper or the CLI fallback, `script` the AppleScript. */
  runAdmin?: (threadId: string, program: string, script: string) => Promise<void>;
}

type Document = Record<string, unknown>;
function isObject(value: unknown): value is Document {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Never follow a substituted symlink or block the plugin on a pipe.
function readDocument(path: string, maxBytes = 4 * 1024 * 1024): Document | null {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    if (path === DEFAULT_ALLOWLIST_PATH && (stat.uid !== 0 || (stat.mode & 0o022) !== 0)) return null;
    const data: unknown = JSON.parse(readFileSync(fd, "utf8"));
    return isObject(data) ? data : null;
  } finally {
    closeSync(fd);
  }
}

const timestamp = z.iso.datetime({ offset: true });
export function readActiveUnlockedThreads(allowlistPath = DEFAULT_ALLOWLIST_PATH, nowMs = Date.now()) {
  const result = new Set<string>();
  try {
    const data = readDocument(allowlistPath);
    if (!data || data.schema_version !== 1) return result;
    const grants = data.allowed_threads;
    if (!isObject(grants)) return result;
    for (const [id, grant] of Object.entries(grants)) {
      if (!thread.safeParse(id).success || !isObject(grant) || typeof grant.reason !== "string") continue;
      const start = Date.parse(timestamp.safeParse(grant.granted_at).data ?? "");
      const end = Date.parse(timestamp.safeParse(grant.expires_at).data ?? "");
      if (start <= nowMs && end > nowMs && end - start <= 24 * 3600_000) result.add(id);
    }
  } catch {
    // A missing or unreadable allowlist never suppresses a request.
  }
  return result;
}

export function readActiveActionGrants(allowlistPath = DEFAULT_ALLOWLIST_PATH, nowMs = Date.now()) {
  const result = new Set<string>();
  try {
    const data = readDocument(allowlistPath);
    if (!data || data.schema_version !== 1) return result;
    const grants = data.action_grants;
    if (!isObject(grants)) return result;
    for (const grant of Object.values(grants)) {
      if (!isObject(grant)) continue;
      if (!thread.safeParse(grant.thread).success || !thread.safeParse(grant.root).success) continue;
      if (typeof grant.action_class !== "string" || !(ACTION_CLASSES as readonly string[]).includes(grant.action_class)) continue;
      if (!hex32.safeParse(grant.action_key).success || grant.uses_max !== 1) continue;
      if (grant.action_class === "db_write" && !hex64.safeParse(grant.proof_sha).success) continue;
      if (typeof grant.request_id !== "string" || !isActionRequestOf(grant.root as string, grant.request_id)) continue;
      const start = Date.parse(timestamp.safeParse(grant.granted_at).data ?? "");
      const end = Date.parse(timestamp.safeParse(grant.expires_at).data ?? "");
      if (start <= nowMs && end > nowMs && end - start <= ACTION_GRANT_TTL_MIN * 60_000) {
        result.add(grant.request_id);
      }
    }
  } catch {
    // A missing or unreadable allowlist never suppresses a request.
  }
  return result;
}

function belongsTo(threadId: string, id: string) {
  const prefix = HARNESS_REQUEST_PREFIX + threadId + ":";
  return typeof id === "string" && id.startsWith(prefix) && id.length > prefix.length;
}

function readRequests(path: string) {
  const doc = readDocument(path, 256_000);
  if (!doc || doc.schema_version !== 1 || !isObject(doc.requests)) return null;
  return { doc, rows: doc.requests };
}

function readActionRequestsDoc(path: string) {
  const doc = readDocument(path, 256_000);
  if (!doc || doc.schema_version !== 1 || !isObject(doc.action_requests)) return null;
  return { doc, rows: doc.action_requests };
}

function validActionRequest(row: unknown): ActionGateRequest | null {
  const parsed = actionRequest.safeParse(row);
  if (!parsed.success) return null;
  const req = parsed.data;
  if (!isActionRequestOf(req.threadId, req.id)) return null;
  if (req.actionClass === "db_write" && !req.proofSha) return null;
  return req;
}

export function readPendingActionRequests({
  requestsPath = DEFAULT_REQUESTS_PATH, allowlistPath, nowMs = Date.now(),
}: HarnessPaths & { nowMs?: number } = {}) {
  const pending = new Map<string, ActionGateRequest>();
  let file;
  try {
    file = readActionRequestsDoc(requestsPath);
  } catch {
    return pending;
  }
  if (!file) return pending;
  const live: ActionGateRequest[] = [];
  for (const [id, row] of Object.entries(file.rows)) {
    const req = validActionRequest(row);
    if (!req || req.id !== id) continue;
    const age = nowMs - req.createdAtMs;
    if (age >= 0 && age <= REQUEST_TTL_MS) live.push(req);
  }
  if (!live.length) return pending;
  const granted = readActiveActionGrants(allowlistPath, nowMs);
  const kept = live
    .filter((req) => !granted.has(req.id))
    .sort((a, b) => b.createdAtMs - a.createdAtMs || b.id.localeCompare(a.id))
    .slice(0, MAX_ACTION_REQUESTS)
    .sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id));
  for (const req of kept) pending.set(req.id, req);
  return pending;
}

export function readPendingHarnessRequests({
  requestsPath = DEFAULT_REQUESTS_PATH, allowlistPath, nowMs = Date.now(),
}: HarnessPaths & { nowMs?: number } = {}) {
  const pending = new Map<string, HarnessLockRequest>();
  let file;
  try {
    file = readRequests(requestsPath);
  } catch {
    return pending;
  }
  if (!file) return pending;
  for (const [id, row] of Object.entries(file.rows)) {
    const req = request.safeParse(row).data;
    if (!req || req.threadId !== id || !belongsTo(id, req.id)) continue;
    const age = nowMs - req.createdAtMs;
    if (age >= 0 && age <= REQUEST_TTL_MS) pending.set(id, req);
  }
  if (pending.size) {
    for (const id of readActiveUnlockedThreads(allowlistPath, nowMs)) pending.delete(id);
  }
  return pending;
}

export function toHarnessLockInteraction(req: HarnessLockRequest): IslandInteraction {
  return {
    id: req.id,
    rawKind: "harness_lock",
    kind: "approval",
    subjectKind: "harness_lock",
    title: "Замок харнесса — открыть на 12 ч?",
    subtitle: req.summary,
    toolName: req.tool ? `harness-lock · ${req.tool}` : "harness-lock",
    plan: "",
    options: [
      { id: "allow_once", label: "Unlock 12h", description: "Touch ID / пароль администратора" },
      { id: "deny", label: "Deny", description: "Оставить под замком" },
    ],
    questions: [],
    diff: [],
    added: 0,
    removed: 0,
    canCancel: false,
    canFeedback: false,
    previewTruncated: false,
  };
}

export function toActionGateInteraction(req: ActionGateRequest): IslandInteraction {
  const badge = `[${ACTION_CLASS_BADGE[req.actionClass]}]`;
  const subtitle = req.proofSummary ? `${req.summary}\nProof: ${req.proofSummary}` : req.summary;
  return {
    id: req.id,
    rawKind: "action_gate",
    kind: "approval",
    subjectKind: "action_gate",
    title: "Разовое действие (15 мин) — одобрить?",
    subtitle,
    toolName: req.tool ? `${badge} · ${req.tool}` : badge,
    plan: "",
    options: [
      { id: "allow_once", label: "Approve once (15 min)", description: "Touch ID / пароль администратора" },
      { id: "deny", label: "Deny", description: "Запретить действие" },
    ],
    questions: [],
    diff: [],
    added: 0,
    removed: 0,
    canCancel: false,
    canFeedback: false,
    previewTruncated: false,
  };
}

// Match the hook's flock on the parent directory across the read/modify/rename.
// Darwin's O_EXLOCK (sys/fcntl.h) isn't exposed by Node. Never block the event loop on contention.
const exclusiveLock = process.platform === "darwin" ? 0x20 : 0;
export function dismissHarnessRequest(threadId: string, requestsPath = DEFAULT_REQUESTS_PATH, expectedId?: string) {
  let directory;
  try {
    directory = openSync(dirname(requestsPath), constants.O_RDONLY | constants.O_DIRECTORY |
      constants.O_NONBLOCK | exclusiveLock);
    const file = readRequests(requestsPath);
    if (!file || !Object.hasOwn(file.rows, threadId)) return;
    const current = file.rows[threadId];
    if (expectedId && (!isObject(current) || current.id !== expectedId)) return;
    delete file.rows[threadId];
    replaceRequests(requestsPath, file.doc);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  } finally {
    if (directory !== undefined) closeSync(directory);
  }
}

export function dismissActionRequest(requestId: string, requestsPath = DEFAULT_REQUESTS_PATH) {
  let directory;
  try {
    directory = openSync(dirname(requestsPath), constants.O_RDONLY | constants.O_DIRECTORY |
      constants.O_NONBLOCK | exclusiveLock);
    const file = readActionRequestsDoc(requestsPath);
    if (!file || !Object.hasOwn(file.rows, requestId)) return;
    delete file.rows[requestId];
    replaceRequests(requestsPath, file.doc);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  } finally {
    if (directory !== undefined) closeSync(directory);
  }
}

function replaceRequests(requestsPath: string, doc: Document) {
  const tmp = requestsPath + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, JSON.stringify(doc) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(tmp, requestsPath);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* No temporary file to clean up. */ }
    throw error;
  }
}

const execute = promisify(execFile);
const SAFE_PATH = /^\/[a-zA-Z0-9_./-]+$/;
/**
 * The Touch ID card's AppleScript. Both commands start from an empty environment, so nothing
 * from BB's process (DEVELOPER_DIR steers the /usr/bin/python3 shim) reaches the root process.
 * The root helper is preferred; without it the card falls back to today's CLI unchanged.
 */
export function adminScript(threadId: string, program: string, helper: boolean, requestId?: string): string;
export function adminScript(req: ActionGateRequest, program: string): string;
export function adminScript(
  target: string | ActionGateRequest,
  program: string,
  helper?: boolean,
  requestId?: string,
) {
  if (typeof target !== "string") {
    if (!SAFE_PATH.test(program)) throw Error("Invalid Action Gate helper path.");
    const valid = validActionRequest(target);
    if (!valid) {
      if (target?.actionClass === "db_write" && !target.proofSha) {
        throw Error("Action Gate db_write requires a proof SHA-256.");
      }
      throw Error("Invalid Action Gate request.");
    }
    const proof = valid.proofSha ? ` --proof-sha ${valid.proofSha}` : "";
    const command = `${program} grant-action ${valid.sourceThreadId} --root ${valid.threadId} --request ${valid.id} --class ${valid.actionClass} --action-key ${valid.actionKey} --ttl-min ${ACTION_GRANT_TTL_MIN} --via touch-id${proof}`;
    return `do shell script "/usr/bin/env -i PATH=${SYSTEM_PATH} ${command}" with administrator privileges`;
  }
  const threadId = target;
  if (!thread.safeParse(threadId).success || !SAFE_PATH.test(program)) throw Error("Invalid Harness Lock command.");
  if (helper && !isRequestOf(threadId, requestId)) throw Error("Invalid Harness Lock request ID.");
  const command = helper
    ? `${program} unlock ${threadId} --request ${requestId} --hours 12 --via touch-id`
    : `${program} unlock ${threadId} --hours 12 --reason 'BB Island'`;
  return `do shell script "/usr/bin/env -i PATH=${SYSTEM_PATH} ${command}" with administrator privileges`;
}
async function authorize(_threadId: string, _program: string, script: string) {
  await execute("/usr/bin/osascript", ["-e", script], { timeout: 90_000, env: { PATH: SYSTEM_PATH } });
}

function validateThread(threadId: string) {
  if (!thread.safeParse(threadId).success) throw Error("Invalid Harness Lock thread ID.");
}

export async function dismissHarnessRequestWithRetry(
  threadId: string,
  requestsPath = DEFAULT_REQUESTS_PATH,
  expectedId?: string,
) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      dismissHarnessRequest(threadId, requestsPath, expectedId);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN" || attempt === 5) throw error;
      await new Promise((done) => setTimeout(done, 10));
    }
  }
}

export async function unlockHarnessThread(
  threadId: string,
  { cliPath = DEFAULT_CLI_PATH, requestsPath, runAdmin = authorize, resolveHelper = resolveUnlockHelper }: HarnessDeps = {},
  expectedId?: string,
) {
  validateThread(threadId);
  const helper = resolveHelper();
  const program = helper ?? cliPath;
  if (typeof program !== "string" || !SAFE_PATH.test(program)) throw Error("Invalid Harness Lock CLI path.");
  const script = adminScript(threadId, program, helper !== null, expectedId);
  try {
    await runAdmin(threadId, program, script);
  } catch (cause) {
    throw Error("Harness Lock authorization was cancelled or failed. Please try again.", { cause });
  }
  try {
    await dismissHarnessRequestWithRetry(threadId, requestsPath, expectedId);
  } catch (error) {
    // Allowlist grant is already active and suppresses the request on the next refresh.
    if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
  }
}

/** Threads whose unlock is being authorized, by Touch ID or by the remote card; shared by both. */
export const authorizing = new Set<string>();
const decision = z.strictObject({
  action: z.literal("decision"),
  optionId: z.enum(["allow_once", "allow_for_session", "deny"]),
});
export async function respondToHarnessLock(
  threadId: string, interactionId: string, input: unknown, deps: HarnessDeps = {},
) {
  validateThread(threadId);
  if (!belongsTo(threadId, interactionId)) throw Error("Invalid Harness Lock interaction ID.");
  const payload = decision.parse(input);
  if (authorizing.has(threadId)) throw Error("Harness Lock authorization already in progress.");
  if (readPendingHarnessRequests(deps).get(threadId)?.id !== interactionId) {
    throw Error("Harness Lock request is no longer pending.");
  }
  if (payload.optionId === "deny") {
    await dismissHarnessRequestWithRetry(threadId, deps.requestsPath, interactionId);
    return;
  }
  authorizing.add(threadId);
  try {
    await unlockHarnessThread(threadId, deps, interactionId);
  } finally {
    authorizing.delete(threadId);
  }
}

export async function dismissActionRequestWithRetry(
  requestId: string,
  requestsPath = DEFAULT_REQUESTS_PATH,
) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      dismissActionRequest(requestId, requestsPath);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN" || attempt === 5) throw error;
      await new Promise((done) => setTimeout(done, 10));
    }
  }
}

export async function grantActionRequest(
  req: ActionGateRequest,
  { requestsPath, runAdmin = authorize, resolveActionHelper = resolveActionGrantHelper }: HarnessDeps = {},
) {
  const valid = validActionRequest(req);
  if (!valid) throw Error("Invalid Action Gate request.");
  const helper = resolveActionHelper();
  if (typeof helper !== "string" || !SAFE_PATH.test(helper)) {
    throw Error("Action Gate root helper is not installed or needs reinstall.");
  }
  const script = adminScript(valid, helper);
  try {
    await runAdmin(valid.threadId, helper, script);
  } catch (cause) {
    throw Error("Action Gate authorization was cancelled or failed. Please try again.", { cause });
  }
  try {
    await dismissActionRequestWithRetry(valid.id, requestsPath);
  } catch (error) {
    // Allowlist grant is already active and suppresses the request on the next refresh.
    if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
  }
}

const actionDecision = z.strictObject({
  action: z.literal("decision"),
  optionId: z.enum(["allow_once", "deny"]),
});
export async function respondToActionGate(
  threadId: string, interactionId: string, input: unknown, deps: HarnessDeps = {},
) {
  validateThread(threadId);
  if (!isActionRequestOf(threadId, interactionId)) throw Error("Invalid Action Gate interaction ID.");
  const payload = actionDecision.parse(input);
  if (authorizing.has(threadId)) throw Error("Action Gate authorization already in progress.");
  const pending = readPendingActionRequests(deps).get(interactionId);
  if (!pending || pending.threadId !== threadId) {
    throw Error("Action Gate request is no longer pending.");
  }
  if (payload.optionId === "deny") {
    await dismissActionRequestWithRetry(interactionId, deps.requestsPath);
    return;
  }
  authorizing.add(threadId);
  try {
    await grantActionRequest(pending, deps);
  } finally {
    authorizing.delete(threadId);
  }
}
