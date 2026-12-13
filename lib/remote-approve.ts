import { timingSafeEqual } from "node:crypto";
import { type FSWatcher, watch } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname } from "node:path";
import {
  type BbPluginApi,
  defineRpcContract,
  type ExperimentalPluginRpcCaller,
  experimental_PluginRpcRefusal as Refusal,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  ACTION_CLASS_BADGE,
  ACTION_CLASSES,
  ACTION_GRANT_TTL_MIN,
  type ActionGateRequest,
  authorizing,
  DEFAULT_REQUESTS_PATH,
  dismissActionRequestWithRetry,
  dismissHarnessRequestWithRetry,
  type HarnessLockRequest,
  type HarnessPaths,
  isActionRequestOf,
  isRequestOf,
  readPendingActionRequests,
  readPendingHarnessRequests,
  REQUEST_TTL_MS,
} from "./harness-lock.ts";
import { resolveActionGrantHelper, resolveUnlockHelper } from "./helper.ts";
import {
  CT_MAX_CHARS,
  decryptFromCard,
  generateCardKey,
  KEY_BITS,
  oaepLabel,
  passwordBytesValid,
  randomToken,
} from "./remote-crypto.ts";
import { macScreen, type Screen } from "./screen.ts";
import { runSudoUnlock, type SudoOutcome, type SudoRequest } from "./sudo-runner.ts";

export const REMOTE_RENDERER_ID = "harness-lock-remote";
export const AWAY_GRACE_MS = 120_000;
export const ROOT_CARD_INTERVAL_MS = 120_000;
export const PER_CARD_LIMIT = 3;
export const FREEZE_MS = 10 * 60_000;
export const GLOBAL_LIMIT = 6;
export const GLOBAL_WINDOW_MS = 3600_000;
export const SCREEN_LOCK_INTERVAL_MS = 60_000;
export const CLOSE_AFTER_FINAL_MS = 15_000;
export const MIN_CARD_LIFE_MS = 60_000;
/** push-notifications flushes its own interaction.pending push this long after the event. */
export const BB_PUSH_COALESCE_MS = 2_000;
const LIMITS_KEY = "remote-approve/limits";

export type RemoteMode = "off" | "away" | "always";
export type CardStatus = "open" | "approved" | "denied" | "expired" | "stale" | "closed";
export type AttemptOutcome =
  | "approved" | "wrong_password" | "frozen" | "paused" | "expired" | "stale" | "busy"
  | "timeout" | "not_locked" | "helper_missing" | "error";

const token = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
const actionClassSchema = z.enum(ACTION_CLASSES);
const display = z.strictObject({
  threadTitle: z.string(),
  tool: z.string(),
  summary: z.string(),
  proofSummary: z.string().optional(),
});
const cardView = z.strictObject({
  kind: z.enum(["harness_lock", "action_gate"]),
  actionClass: actionClassSchema.nullable(),
  status: z.enum(["open", "approved", "denied", "expired", "stale", "closed"]),
  requestId: z.string(),
  display,
  key: z.strictObject({ spki: z.string(), nonce: z.string() }).nullable(),
  attemptsLeft: z.number().int(),
  frozenUntilMs: z.number().nullable(),
  pausedUntilMs: z.number().nullable(),
  expiresAtMs: z.number(),
  approvedHours: z.number().nullable(),
  approvedTtlMin: z.number().nullable(),
});
const attemptView = z.strictObject({
  outcome: z.enum([
    "approved", "wrong_password", "frozen", "paused", "expired", "stale", "busy",
    "timeout", "not_locked", "helper_missing", "error",
  ]),
  attemptsLeft: z.number().int(),
  frozenUntilMs: z.number().nullable(),
  pausedUntilMs: z.number().nullable(),
});
export type CardView = z.infer<typeof cardView>;
export type AttemptView = z.infer<typeof attemptView>;

export const remoteApproveContract = defineRpcContract({
  "harnessLock.card": { input: z.strictObject({ cardId: token }), output: cardView },
  "harnessLock.attempt": {
    input: z.strictObject({
      cardId: token,
      requestId: z.string().max(256),
      nonce: token,
      hours: z.union([z.literal(2), z.literal(12)]).optional(),
      ct: z.string().min(1).max(CT_MAX_CHARS),
    }),
    output: attemptView,
  },
  "harnessLock.deny": {
    input: z.strictObject({ cardId: token, requestId: z.string().max(256) }),
    output: z.strictObject({ ok: z.literal(true) }),
  },
});

/** Kept in kv so a reload does not reset them, and merged monotonically with memory. */
interface Limits {
  /** One entry per wrong attempt, `<ms>.<random>`, so equal timestamps never merge into one. */
  wrong: string[];
  requests: Record<string, { wrong: number; frozenUntilMs: number; atMs: number }>;
  carded: Record<string, number>;
  lastCardAt: Record<string, number>;
  pushed: Record<string, number>;
  pauseWarnedUntil: number;
}
const wrongAt = (entry: string) => Number(entry.slice(0, entry.indexOf(".")));
const emptyLimits = (): Limits => ({ wrong: [], requests: {}, carded: {}, lastCardAt: {}, pushed: {}, pauseWarnedUntil: 0 });
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {};
}
function mergeTimes(a: Record<string, number>, b: unknown) {
  for (const [k, v] of Object.entries(asRecord(b))) a[k] = Math.max(a[k] ?? 0, num(v));
}
export function mergeLimits(into: Limits, raw: unknown) {
  const src = asRecord(raw);
  const wrong = new Set(into.wrong);
  if (Array.isArray(src.wrong)) for (const e of src.wrong) if (typeof e === "string" && /^\d{1,16}\.[A-Za-z0-9_-]{1,16}$/.test(e)) wrong.add(e);
  into.wrong = [...wrong].sort((a, b) => wrongAt(a) - wrongAt(b));
  for (const [id, row] of Object.entries(asRecord(src.requests))) {
    const r = asRecord(row), mine = into.requests[id] ?? { wrong: 0, frozenUntilMs: 0, atMs: 0 };
    into.requests[id] = {
      wrong: Math.max(mine.wrong, num(r.wrong)),
      frozenUntilMs: Math.max(mine.frozenUntilMs, num(r.frozenUntilMs)),
      atMs: Math.max(mine.atMs, num(r.atMs)),
    };
  }
  mergeTimes(into.carded, src.carded);
  mergeTimes(into.lastCardAt, src.lastCardAt);
  mergeTimes(into.pushed, src.pushed);
  into.pauseWarnedUntil = Math.max(into.pauseWarnedUntil, num(src.pauseWarnedUntil));
  return into;
}
function prune(limits: Limits, now: number) {
  const keep = now - 2 * GLOBAL_WINDOW_MS;
  limits.wrong = limits.wrong.filter((e) => wrongAt(e) > now - GLOBAL_WINDOW_MS);
  for (const table of [limits.carded, limits.lastCardAt, limits.pushed]) {
    for (const [k, t] of Object.entries(table)) if (t < keep) delete table[k];
  }
  for (const [k, r] of Object.entries(limits.requests)) if (r.atMs < keep && r.frozenUntilMs < now) delete limits.requests[k];
}

// Token shapes that are secrets whatever they look like.
const SECRET_PREFIX = /^(?:gh[pousr]_|github_pat_|glpat-|xox[abprs]-|AKIA|ASIA|AIza|eyJ|sk-ant-|sk-proj-|[sr]k_(?:live|test)_)/;
/**
 * A random token flips between lower case, upper case and digits about every other character;
 * paths, kebab-case names, dates and camelCase words almost never do. A capital followed by lower
 * case (a word start) does not count, and any other character starts a new run.
 */
function looksRandom(text: string) {
  let flips = 0, chars = 0, prev = -1;
  for (const ch of text) {
    const kind = ch >= "0" && ch <= "9" ? 0 : ch >= "a" && ch <= "z" ? 1 : ch >= "A" && ch <= "Z" ? 2 : -1;
    if (kind < 0) {
      prev = -1;
      continue;
    }
    chars++;
    if (prev >= 0 && kind !== prev && !(prev === 2 && kind === 1)) flips++;
    prev = kind;
  }
  return chars >= 16 && flips / chars >= 0.2;
}
const secretLike = (text: string) => SECRET_PREFIX.test(text) || looksRandom(text);
// A secret inside a path loses only its own segment; a run that is one token (base64 may hold "/") goes whole.
// "=" counts only as trailing base64 padding, so "VAR=" or "?id=" never glues onto a token and hides its prefix.
function redactTokens(text: string) {
  return text.replace(/[A-Za-z0-9+/_-]{20,}={0,2}/g, (run) => {
    const pieces = run.split("/"), secret = (piece: string) => piece.length >= 20 && secretLike(piece);
    if (pieces.some(secret)) return pieces.map((piece) => (secret(piece) ? "…" : piece)).join("/");
    return run.length >= 32 && secretLike(run) ? "…" : run;
  });
}

/** One line for a push or a card: no control characters, likely secrets redacted, paths kept, capped. */
export function sanitize(text: string, max: number) {
  const clean = redactTokens(
    text
      .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
      // "Authorization: Bearer <secret>": the scheme word stays, the secret after it goes.
      .replace(/\b(token|secret|passw(?:or)?d|api[_-]?key|authorization|bearer|cookie)\b(\s*[=:]\s*|\s+)((?:bearer|basic|token)\s+)?\S+/gi, "$1$2$3…"),
  )
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > max ? clean.slice(0, max - 1).trimEnd() + "…" : clean;
}
const HOME = homedir();
function shortenHome(text: string) {
  return HOME.length > 1 ? text.split(HOME + "/").join("~/") : text;
}
/** What the request touches: the hook writes `<tool>: <target>`, and the card already names the tool. */
export function targetText(req: Pick<HarnessLockRequest, "tool" | "summary">) {
  const prefix = `${req.tool}: `;
  const text = req.summary.startsWith(prefix) ? req.summary.slice(prefix.length) : req.summary;
  return shortenHome(text);
}
export function formTitle(req: Pick<HarnessLockRequest, "tool" | "summary">) {
  return sanitize(`Замок: ${req.tool} · ${targetText(req)}`, 80);
}
export function actionFormTitle(req: Pick<ActionGateRequest, "actionClass" | "tool" | "summary">) {
  return sanitize(`[${ACTION_CLASS_BADGE[req.actionClass]}] ${req.tool} · ${targetText(req)}`, 80);
}

interface Card {
  kind: "harness_lock" | "action_gate";
  action: ActionGateRequest | null;
  cardId: string;
  root: string;
  requestId: string;
  display: z.infer<typeof display>;
  openedAtMs: number;
  /** First harnessLock.card call: when some client first showed this card. */
  viewedAtMs: number | null;
  expiresAtMs: number;
  abort: AbortController;
  key: { privateKey: CryptoKey; spki: string; nonce: string } | null;
  keying: Promise<void> | null;
  status: CardStatus;
  approvedHours: number | null;
  approvedTtlMin: number | null;
}

type Bb = Pick<BbPluginApi, "ui" | "log" | "storage"> & {
  sdk: Pick<BbPluginApi["sdk"], "plugins"> & { threads: Pick<BbPluginApi["sdk"]["threads"], "list"> };
};
export interface RemoteDeps {
  bb: Bb;
  mode: () => RemoteMode;
  paths?: HarnessPaths;
  now?: () => number;
  screen?: Screen;
  resolveHelper?: () => string | null;
  resolveActionHelper?: () => string | null;
  runSudo?: (request: SudoRequest) => Promise<{ outcome: SudoOutcome }>;
  keyBits?: number;
  sleep?: (ms: number) => Promise<void>;
  pushCheckDelayMs?: number;
}

const sameText = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const pushResult = z.object({ ok: z.literal(true), channels: z.array(z.string()) });
const levels = z.object({
  threads: z.record(z.string(), z.object({
    own: z.string(),
    ancestorCap: z.object({ level: z.string() }).nullable(),
  })),
});
function rejectPlugins(caller: ExperimentalPluginRpcCaller) {
  if (caller.kind === "plugin") throw new Refusal({ code: "forbidden", message: "Not available to plugins." });
}

export function createRemoteApprove(deps: RemoteDeps) {
  const { bb } = deps;
  const now = deps.now ?? Date.now;
  const screen = deps.screen ?? macScreen;
  const resolveHelper = deps.resolveHelper ?? (() => resolveUnlockHelper());
  const resolveActionHelper = deps.resolveActionHelper ?? (() => resolveActionGrantHelper());
  const runSudo = deps.runSudo ?? ((request: SudoRequest) => runSudoUnlock(request));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const requestsPath = deps.paths?.requestsPath ?? DEFAULT_REQUESTS_PATH;
  const cards = new Map<string, Card>(), openByRoot = new Map<string, Card>(), openActions = new Map<string, Card>();
  const limits = emptyLimits();
  const timers = new Set<NodeJS.Timeout>();
  let inFlight: Card | null = null, lastScreenLockAt = -Infinity, syncing: Promise<void> | null = null, again = false;
  let watcher: FSWatcher | undefined, interval: NodeJS.Timeout | undefined, stopped = false;

  const later = (fn: () => void, ms: number) => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    t.unref?.();
    timers.add(t);
  };
  async function loadLimits() {
    try {
      mergeLimits(limits, await bb.storage.kv.get(LIMITS_KEY));
    } catch {
      // Memory keeps the higher counts; kv is only the copy that survives a reload.
    }
    prune(limits, now());
  }
  async function saveLimits() {
    try {
      await bb.storage.kv.set(LIMITS_KEY, limits);
    } catch {
      // Memory still enforces every limit while this server runs.
    }
  }
  function pausedUntil(at = now()) {
    const recent = limits.wrong.map(wrongAt).filter((t) => t > at - GLOBAL_WINDOW_MS).sort((a, b) => a - b);
    return recent.length >= GLOBAL_LIMIT ? recent[recent.length - GLOBAL_LIMIT] + GLOBAL_WINDOW_MS : null;
  }
  function frozenUntil(requestId: string, at = now()) {
    const until = limits.requests[requestId]?.frozenUntilMs ?? 0;
    return until > at ? until : null;
  }
  function attemptsLeft(requestId: string) {
    if (frozenUntil(requestId)) return 0;
    return PER_CARD_LIMIT - ((limits.requests[requestId]?.wrong ?? 0) % PER_CARD_LIMIT);
  }
  function retire(card: Card) {
    card.key = null;
  }
  function finish(card: Card, status: CardStatus) {
    if (card.status === "open") card.status = status;
    retire(card);
    if (card.kind === "action_gate") {
      if (openActions.get(card.requestId) === card) openActions.delete(card.requestId);
    } else if (openByRoot.get(card.root) === card) {
      openByRoot.delete(card.root);
    }
    if (status === "approved" || status === "denied") later(() => card.abort.abort(), CLOSE_AFTER_FINAL_MS);
    else card.abort.abort();
  }
  function describe(card: Card) {
    if (card.status === "approved") {
      return card.kind === "action_gate"
        ? { title: `Одобрено на 1 раз (${card.approvedTtlMin ?? ACTION_GRANT_TTL_MIN} мин)` }
        : { title: `Разблокировано на ${card.approvedHours} ч` };
    }
    if (card.status === "denied") return { title: "Отклонено" };
    if (card.status === "expired") return { title: "Истекло" };
    return { title: "Закрыто" };
  }
  async function send(input: { title: string; body: string; threadId?: string }) {
    try {
      await bb.sdk.plugins.callRpc({ pluginId: "push-notifications", method: "notifications.send", input, outputSchema: pushResult });
    } catch {
      bb.log.warn("remote_push_failed");
    }
  }
  async function recordWrong(card: Card) {
    const at = now(), row = limits.requests[card.requestId] ?? { wrong: 0, frozenUntilMs: 0, atMs: 0 };
    row.wrong++;
    row.atMs = at;
    if (row.wrong % PER_CARD_LIMIT === 0) {
      row.frozenUntilMs = at + FREEZE_MS;
      retire(card);
    }
    limits.requests[card.requestId] = row;
    limits.wrong.push(`${at}.${randomToken(6)}`);
    const pause = pausedUntil(at);
    if (pause !== null) for (const c of cards.values()) retire(c);
    const warn = pause !== null && limits.pauseWarnedUntil < pause;
    if (warn) limits.pauseWarnedUntil = pause;
    await saveLimits();
    if (warn) {
      const until = new Date(pause).toLocaleTimeString("ru-RU", { timeZone: "Asia/Tbilisi", hour: "2-digit", minute: "2-digit" });
      await send({ title: "Замок харнесса", body: `${GLOBAL_LIMIT} неверных паролей за час — карточки на паузе до ${until}` });
    }
  }
  async function threadTitle(id: string) {
    try {
      const rows = await bb.sdk.threads.list({ threadIds: [id], includeHidden: true, archived: false, limit: 1 });
      const row = rows.find((r) => r.id === id);
      // A new thread has no title yet; BB shows its fallback title, and so do we.
      return row ? { title: sanitize(row.title || row.titleFallback || "", 80), row } : { title: "", row: null };
    } catch {
      return { title: "", row: null };
    }
  }
  // The push plugin pushes on interaction.pending by itself, except for hidden threads and threads
  // already read (BB Desktop left open on it). Then one explicit push goes out, unless muted.
  // A card first shown after BB's own push went out was opened from that push (or the user is on
  // it already): the thread reads as read now, but a second push would only repeat the first.
  // A card shown at once is BB Desktop rendering it on the Mac, which is exactly the case to push.
  const viewedAfterBbPush = (card: Card) =>
    card.viewedAtMs !== null && card.viewedAtMs >= card.openedAtMs + BB_PUSH_COALESCE_MS;
  async function fallbackPush(card: Card, title: string) {
    await sleep(deps.pushCheckDelayMs ?? 5_000);
    if (stopped || card.status !== "open" || limits.pushed[card.requestId] || viewedAfterBbPush(card)) return;
    const { title: threadName, row } = await threadTitle(card.root);
    if (!row || stopped || card.status !== "open" || viewedAfterBbPush(card)) return;
    const hidden = row.visibility !== "visible", read = (row.lastReadAt ?? 0) >= card.openedAtMs;
    if (!hidden && !read) return;
    try {
      const out = await bb.sdk.plugins.callRpc({
        pluginId: "push-notifications", method: "threadNotifications.list", input: { threadIds: [card.root] }, outputSchema: levels,
      });
      const level = out.threads[card.root];
      if (level?.own === "muted" || level?.ancestorCap?.level === "muted") return;
    } catch {
      return; // Without the level we cannot respect a mute, so we stay quiet.
    }
    if (stopped || card.status !== "open" || limits.pushed[card.requestId]) return;
    limits.pushed[card.requestId] = now();
    await saveLimits();
    await send({ title: threadName || "BB", body: title, threadId: card.root });
  }
  async function open(req: HarnessLockRequest) {
    const threadName = (await threadTitle(req.threadId)).title;
    if (stopped || openByRoot.has(req.threadId)) return;
    const at = now(), card: Card = {
      kind: "harness_lock",
      action: null,
      cardId: randomToken(16),
      root: req.threadId,
      requestId: req.id,
      display: { threadTitle: threadName, tool: sanitize(req.tool, 60), summary: sanitize(targetText(req), 200) },
      openedAtMs: at,
      viewedAtMs: null,
      expiresAtMs: req.createdAtMs + REQUEST_TTL_MS,
      abort: new AbortController(),
      key: null,
      keying: null,
      status: "open",
      approvedHours: null,
      approvedTtlMin: null,
    };
    limits.carded[req.id] = at;
    limits.lastCardAt[req.threadId] = at;
    cards.set(card.cardId, card);
    openByRoot.set(card.root, card);
    await saveLimits();
    if (stopped || card.status !== "open") {
      // stop() ran while the counters were saving: no form was shown, so the request stays cardable.
      cards.delete(card.cardId);
      if (openByRoot.get(card.root) === card) openByRoot.delete(card.root);
      delete limits.carded[req.id];
      delete limits.lastCardAt[req.threadId];
      await saveLimits();
      return;
    }
    const title = formTitle(req);
    bb.log.info(`remote_card opened ${card.cardId}`);
    void bb.ui.requestInput({
      threadId: card.root,
      rendererId: REMOTE_RENDERER_ID,
      title,
      payload: { v: 1, cardId: card.cardId, requestId: card.requestId, ...card.display },
      timeoutMs: Math.max(1_000, card.expiresAtMs - now()),
      presentation: { label: { pending: "Замок харнесса ждёт одобрения", completed: "Замок харнесса" } },
      describeSubmission: () => describe(card),
    }, { signal: card.abort.signal })
      .catch(() => undefined)
      .finally(() => finish(card, "closed"));
    void fallbackPush(card, title).catch(() => {});
  }
  async function openAction(req: ActionGateRequest) {
    const threadName = (await threadTitle(req.threadId)).title;
    if (stopped || openActions.has(req.id)) return;
    const at = now();
    const cardDisplay: z.infer<typeof display> = {
      threadTitle: threadName,
      tool: sanitize(req.tool, 60),
      summary: sanitize(targetText(req), 200),
      ...(req.proofSummary ? { proofSummary: sanitize(shortenHome(req.proofSummary), 240) } : {}),
    };
    const card: Card = {
      kind: "action_gate",
      action: req,
      cardId: randomToken(16),
      root: req.threadId,
      requestId: req.id,
      display: cardDisplay,
      openedAtMs: at,
      viewedAtMs: null,
      expiresAtMs: req.createdAtMs + REQUEST_TTL_MS,
      abort: new AbortController(),
      key: null,
      keying: null,
      status: "open",
      approvedHours: null,
      approvedTtlMin: null,
    };
    limits.carded[req.id] = at;
    cards.set(card.cardId, card);
    openActions.set(card.requestId, card);
    await saveLimits();
    if (stopped || card.status !== "open") {
      cards.delete(card.cardId);
      if (openActions.get(card.requestId) === card) openActions.delete(card.requestId);
      delete limits.carded[req.id];
      await saveLimits();
      return;
    }
    const title = actionFormTitle(req);
    bb.log.info(`remote_action_card opened ${card.cardId}`);
    void bb.ui.requestInput({
      threadId: card.root,
      rendererId: REMOTE_RENDERER_ID,
      title,
      payload: {
        v: 1, kind: "action_gate", actionClass: req.actionClass,
        cardId: card.cardId, requestId: card.requestId, ...card.display,
      },
      timeoutMs: Math.max(1_000, card.expiresAtMs - now()),
      presentation: { label: { pending: "Разовое действие ждёт одобрения", completed: "Разовое действие" } },
      describeSubmission: () => describe(card),
    }, { signal: card.abort.signal })
      .catch(() => undefined)
      .finally(() => finish(card, "closed"));
    void fallbackPush(card, title).catch(() => {});
  }
  function sameActionTarget(a: ActionGateRequest, b: ActionGateRequest) {
    return a.id === b.id && a.threadId === b.threadId && a.sourceThreadId === b.sourceThreadId &&
      a.actionClass === b.actionClass && a.actionKey === b.actionKey && (a.proofSha ?? null) === (b.proofSha ?? null);
  }
  function reconcileCard(
    card: Card,
    pending: Map<string, HarnessLockRequest>,
    pendingActions?: Map<string, ActionGateRequest>,
  ) {
    if (card.status !== "open") return;
    if (now() >= card.expiresAtMs) finish(card, "expired");
    else if (card.kind === "action_gate") {
      const current = pendingActions?.get(card.requestId);
      if (!current || !card.action || !sameActionTarget(current, card.action)) finish(card, "stale");
    } else if (pending.get(card.root)?.id !== card.requestId) {
      finish(card, "stale");
    }
  }
  async function syncOnce() {
    const mode = deps.mode(), atNow = now();
    const pending = readPendingHarnessRequests({ ...deps.paths, nowMs: atNow });
    const actionHelper = resolveActionHelper();
    const pendingActions = actionHelper
      ? readPendingActionRequests({ ...deps.paths, nowMs: atNow })
      : new Map<string, ActionGateRequest>();
    for (const [id, c] of cards) if (c.status !== "open" && now() > c.expiresAtMs + GLOBAL_WINDOW_MS) cards.delete(id);
    for (const card of [...openByRoot.values()]) {
      if (mode === "off") finish(card, "stale");
      else reconcileCard(card, pending, pendingActions);
    }
    for (const card of [...openActions.values()]) {
      if (mode === "off" || !actionHelper) finish(card, "stale");
      else reconcileCard(card, pending, pendingActions);
    }
    if (mode === "off") return;
    const canUnlock = pending.size > 0 && Boolean(resolveHelper());
    const canAction = pendingActions.size > 0 && Boolean(actionHelper);
    if (!canUnlock && !canAction) return;
    await loadLimits();
    if (stopped) return;
    let locked: boolean | null | undefined;
    if (canUnlock) {
      for (const req of pending.values()) {
        if (stopped) return;
        const at = now();
        // The helper refuses any other id shape, so a card for it could never approve.
        if (!isRequestOf(req.threadId, req.id)) continue;
        if (limits.carded[req.id] || openByRoot.has(req.threadId)) continue;
        if (req.createdAtMs + REQUEST_TTL_MS - at < MIN_CARD_LIFE_MS) continue;
        if (at - (limits.lastCardAt[req.threadId] ?? -Infinity) < ROOT_CARD_INTERVAL_MS) continue;
        if (mode === "away" && at - req.createdAtMs < AWAY_GRACE_MS) {
          locked ??= await screen.isLocked();
          if (stopped) return;
          if (locked !== true) continue;
        }
        await open(req);
      }
    }
    if (canAction) {
      for (const req of pendingActions.values()) {
        if (stopped) return;
        const at = now();
        if (!isActionRequestOf(req.threadId, req.id)) continue;
        if (limits.carded[req.id] || openActions.has(req.id)) continue;
        if (req.createdAtMs + REQUEST_TTL_MS - at < MIN_CARD_LIFE_MS) continue;
        if (mode === "away" && at - req.createdAtMs < AWAY_GRACE_MS) {
          locked ??= await screen.isLocked();
          if (stopped) return;
          if (locked !== true) continue;
        }
        await openAction(req);
      }
    }
  }
  function sync(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (syncing) {
      again = true;
      return syncing;
    }
    syncing = (async () => {
      do {
        again = false;
        try {
          await syncOnce();
        } catch {
          bb.log.warn("remote_sync_failed");
        }
      } while (again && !stopped);
    })().finally(() => {
      syncing = null;
    });
    return syncing;
  }
  function find(cardId: string) {
    const card = cards.get(cardId);
    if (!card) throw new Refusal({ code: "not_found", message: "Card not found." });
    const atNow = now();
    reconcileCard(
      card,
      readPendingHarnessRequests({ ...deps.paths, nowMs: atNow }),
      card.kind === "action_gate" ? readPendingActionRequests({ ...deps.paths, nowMs: atNow }) : undefined,
    );
    return card;
  }
  async function ensureKey(card: Card) {
    if (card.key || card.status !== "open") return;
    card.keying ??= generateCardKey(deps.keyBits ?? KEY_BITS).then(({ privateKey, spki }) => {
      if (card.status === "open") card.key = { privateKey, spki, nonce: randomToken(16) };
    }).finally(() => {
      card.keying = null;
    });
    await card.keying;
  }
  const limitView = (card: Card) => ({
    attemptsLeft: attemptsLeft(card.requestId),
    frozenUntilMs: frozenUntil(card.requestId),
    pausedUntilMs: pausedUntil(),
  });
  async function lockScreen() {
    if ((await screen.isLocked()) === true) return true;
    if (now() - lastScreenLockAt < SCREEN_LOCK_INTERVAL_MS) return false;
    lastScreenLockAt = now();
    try {
      await screen.lock();
    } catch {
      return false;
    }
    for (let i = 0; i < 20; i++) {
      await sleep(250);
      if ((await screen.isLocked()) === true) return true;
    }
    return false;
  }

  async function card({ cardId }: { cardId: string }, ctx: { experimental_caller: ExperimentalPluginRpcCaller }): Promise<CardView> {
    rejectPlugins(ctx.experimental_caller);
    const c = find(cardId);
    c.viewedAtMs ??= now();
    await loadLimits();
    const limit = limitView(c);
    // While this card's own attempt runs, its spent key stays spent: no fresh key until it answers.
    if (c.status === "open" && !limit.frozenUntilMs && !limit.pausedUntilMs && inFlight !== c) await ensureKey(c);
    const key = c.status === "open" && c.key && !limit.frozenUntilMs && !limit.pausedUntilMs
      ? { spki: c.key.spki, nonce: c.key.nonce }
      : null;
    return {
      kind: c.kind,
      actionClass: c.action?.actionClass ?? null,
      status: c.status, requestId: c.requestId, display: c.display, key, ...limit,
      expiresAtMs: c.expiresAtMs, approvedHours: c.approvedHours, approvedTtlMin: c.approvedTtlMin,
    };
  }

  async function attempt(
    input: { cardId: string; requestId: string; nonce: string; hours?: 2 | 12; ct: string },
    ctx: { experimental_caller: ExperimentalPluginRpcCaller },
  ): Promise<AttemptView> {
    rejectPlugins(ctx.experimental_caller);
    const c = find(input.cardId);
    const reply = (outcome: AttemptOutcome): AttemptView => {
      bb.log.info(`remote_attempt ${outcome} ${c.cardId}`);
      return { outcome, ...limitView(c) };
    };
    if (c.status === "expired") return reply("expired");
    if (c.status !== "open" || !sameText(c.requestId, input.requestId)) return reply("stale");
    if (c.kind === "harness_lock" && input.hours !== 2 && input.hours !== 12) return reply("error");
    await loadLimits();
    if (frozenUntil(c.requestId)) return reply("frozen");
    if (pausedUntil()) return reply("paused");
    if (inFlight || authorizing.has(c.root)) return reply("busy");
    const helper = c.kind === "action_gate" ? resolveActionHelper() : resolveHelper();
    if (!helper) return reply("helper_missing");
    const key = c.key;
    if (!key || !sameText(key.nonce, input.nonce)) return reply("stale");
    inFlight = c;
    authorizing.add(c.root);
    retire(c); // The nonce and key are spent before anything else happens.
    let password: Uint8Array | null = null;
    try {
      password = await decryptFromCard(key.privateKey, oaepLabel(c.cardId, c.requestId, key.nonce), input.ct);
      if (!password || !passwordBytesValid(password)) {
        await recordWrong(c);
        return reply("wrong_password");
      }
      if (!(await lockScreen())) return reply("not_locked");
      const atNow = now();
      reconcileCard(
        c,
        readPendingHarnessRequests({ ...deps.paths, nowMs: atNow }),
        c.kind === "action_gate" ? readPendingActionRequests({ ...deps.paths, nowMs: atNow }) : undefined,
      );
      if (c.status !== "open") return reply(c.status === "expired" ? "expired" : "stale");
      let sudoReq: SudoRequest;
      if (c.kind === "action_gate") {
        const act = c.action;
        if (!act) return reply("stale");
        sudoReq = {
          kind: "action_gate",
          helper,
          root: act.threadId,
          sourceThreadId: act.sourceThreadId,
          requestId: act.id,
          actionClass: act.actionClass,
          actionKey: act.actionKey,
          ttlMin: ACTION_GRANT_TTL_MIN,
          ...(act.proofSha ? { proofSha: act.proofSha } : {}),
          password,
        };
      } else {
        sudoReq = { helper, root: c.root, requestId: c.requestId, hours: input.hours!, password };
      }
      const { outcome } = await runSudo(sudoReq);
      password = null; // The runner zeroed it.
      if (outcome === "approved") {
        if (c.kind === "action_gate") {
          c.approvedTtlMin = ACTION_GRANT_TTL_MIN;
          try {
            await dismissActionRequestWithRetry(c.requestId, requestsPath);
          } catch {
            // The grant is live; the hook and the tracker drop the request on their next read.
          }
        } else {
          c.approvedHours = input.hours!;
          try {
            await dismissHarnessRequestWithRetry(c.root, requestsPath, c.requestId);
          } catch {
            // The grant is live; the hook and the tracker drop the request on their next read.
          }
        }
        finish(c, "approved");
        return reply("approved");
      }
      if (outcome === "wrong_password") await recordWrong(c);
      return reply(outcome);
    } catch {
      return reply("error");
    } finally {
      password?.fill(0);
      inFlight = null;
      authorizing.delete(c.root);
    }
  }

  async function deny(input: { cardId: string; requestId: string }, ctx: { experimental_caller: ExperimentalPluginRpcCaller }) {
    rejectPlugins(ctx.experimental_caller);
    const c = find(input.cardId);
    if (c.status !== "open" || !sameText(c.requestId, input.requestId)) {
      throw new Refusal({ code: "conflict", message: "This card is closed." });
    }
    if (authorizing.has(c.root)) throw new Refusal({ code: "conflict", message: "An unlock is in progress." });
    if (c.kind === "action_gate") {
      await dismissActionRequestWithRetry(c.requestId, requestsPath);
    } else {
      await dismissHarnessRequestWithRetry(c.root, requestsPath, c.requestId);
    }
    finish(c, "denied");
    bb.log.info(`remote_deny ${c.cardId}`);
    return { ok: true as const };
  }

  return {
    rpc: {
      "harnessLock.card": card,
      "harnessLock.attempt": attempt,
      "harnessLock.deny": deny,
    },
    sync,
    start() {
      stopped = false;
      try {
        watcher = watch(dirname(requestsPath), (_, name) => {
          if (!name || name === basename(requestsPath)) void sync();
        });
        watcher.on("error", () => watcher?.close());
      } catch {
        // The interval below still notices new requests.
      }
      interval = setInterval(() => void sync(), 10_000);
      interval.unref?.();
      return sync();
    },
    stop() {
      stopped = true;
      watcher?.close();
      clearInterval(interval);
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const c of cards.values()) finish(c, "closed");
      cards.clear();
      openByRoot.clear();
      openActions.clear();
    },
    /** Test and diagnostics view; never exposes keys. */
    get cards() {
      return [...cards.values()].map(({ cardId, root, requestId, status, expiresAtMs }) => ({ cardId, root, requestId, status, expiresAtMs }));
    },
  };
}
