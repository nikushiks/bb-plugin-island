import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { IslandInteraction } from "./interactions.ts";

export const HARNESS_REQUEST_PREFIX = "harness-lock:";
export const DEFAULT_REQUESTS_PATH = join(homedir(), ".bb/harness-lock-requests.json");
export const DEFAULT_ALLOWLIST_PATH = "/etc/zinit-harness-allowlist.json";
export const DEFAULT_CLI_PATH = "/Users/nika/Code/agent-kit/bin/harness-lock";
export const REQUEST_TTL_MS = 30 * 60 * 1000;

const thread = z.string().regex(/^thr_[a-z0-9]+$/);
const request = z.object({
  id: z.string().max(256),
  threadId: thread,
  sourceThreadId: thread.optional(),
  tool: z.string(),
  summary: z.string(),
  createdAtMs: z.number().int().nonnegative(),
});
export type HarnessLockRequest = z.infer<typeof request>;
export interface HarnessPaths {
  requestsPath?: string;
  allowlistPath?: string;
}
export interface HarnessDeps extends HarnessPaths {
  cliPath?: string;
  runAdmin?: (threadId: string, cliPath: string) => Promise<void>;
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

function belongsTo(threadId: string, id: string) {
  const prefix = HARNESS_REQUEST_PREFIX + threadId + ":";
  return typeof id === "string" && id.startsWith(prefix) && id.length > prefix.length;
}

function readRequests(path: string) {
  const doc = readDocument(path, 256_000);
  if (!doc || doc.schema_version !== 1 || !isObject(doc.requests)) return null;
  return { doc, rows: doc.requests };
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
async function authorize(threadId: string, cliPath: string) {
  const script = `do shell script "${cliPath} unlock ${threadId} --hours 12 --reason 'BB Island'" with administrator privileges`;
  await execute("osascript", ["-e", script], { timeout: 90_000 });
}

function validateThread(threadId: string) {
  if (!thread.safeParse(threadId).success) throw Error("Invalid Harness Lock thread ID.");
}

async function dismissHarnessRequestWithRetry(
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
  { cliPath = DEFAULT_CLI_PATH, requestsPath, runAdmin = authorize }: HarnessDeps = {},
  expectedId?: string,
) {
  validateThread(threadId);
  if (typeof cliPath !== "string" || !/^\/[a-zA-Z0-9_./-]+$/.test(cliPath)) throw Error("Invalid Harness Lock CLI path.");
  try {
    await runAdmin(threadId, cliPath);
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

const authorizing = new Set<string>();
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
