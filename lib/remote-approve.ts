import { timingSafeEqual } from "node:crypto";
import { type FSWatcher, watch } from "node:fs";
import { basename, dirname } from "node:path";
import {
  type BbPluginApi,
  defineRpcContract,
  type ExperimentalPluginRpcCaller,
  experimental_PluginRpcRefusal as Refusal,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  authorizing,
  DEFAULT_REQUESTS_PATH,
  dismissHarnessRequestWithRetry,
  type HarnessLockRequest,
  type HarnessPaths,
  readPendingHarnessRequests,
  REQUEST_TTL_MS,
} from "./harness-lock.ts";
import { resolveUnlockHelper } from "./helper.ts";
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
const LIMITS_KEY = "remote-approve/limits";

export type RemoteMode = "off" | "away" | "always";
export type CardStatus = "open" | "approved" | "denied" | "expired" | "stale" | "closed";
export type AttemptOutcome =
  | "approved" | "wrong_password" | "frozen" | "paused" | "expired" | "stale" | "busy"
  | "timeout" | "not_locked" | "helper_missing" | "error";

const token = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
const display = z.strictObject({ threadTitle: z.string(), tool: z.string(), summary: z.string() });
const cardView = z.strictObject({
  status: z.enum(["open", "approved", "denied", "expired", "stale", "closed"]),
  requestId: z.string(),
  display,
  key: z.strictObject({ spki: z.string(), nonce: z.string() }).nullable(),
  attemptsLeft: z.number().int(),
  frozenUntilMs: z.number().nullable(),
  pausedUntilMs: z.number().nullable(),
  expiresAtMs: z.number(),
  approvedHours: z.number().nullable(),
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
      hours: z.union([z.literal(2), z.literal(12)]),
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

/** One line for a push or a card: no control characters, likely secrets redacted, capped. */
export function sanitize(text: string, max: number) {
  const clean = text
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\b(token|secret|passw(?:or)?d|api[_-]?key|authorization|bearer|cookie)\b(\s*[=:]\s*|\s+)\S+/gi, "$1$2…")
    .replace(/[A-Za-z0-9+/_=-]{32,}/g, "…")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > max ? clean.slice(0, max - 1).trimEnd() + "…" : clean;
}
export function formTitle(req: Pick<HarnessLockRequest, "tool" | "summary">) {
  return sanitize(`Замок: ${req.tool} · ${req.summary}`, 80);
}

interface Card {
  cardId: string;
  root: string;
  requestId: string;
  display: z.infer<typeof display>;
  openedAtMs: number;
  expiresAtMs: number;
  abort: AbortController;
  key: { privateKey: CryptoKey; spki: string; nonce: string } | null;
  keying: Promise<void> | null;
  status: CardStatus;
  approvedHours: number | null;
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
  const runSudo = deps.runSudo ?? ((request: SudoRequest) => runSudoUnlock(request));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const requestsPath = deps.paths?.requestsPath ?? DEFAULT_REQUESTS_PATH;
  const cards = new Map<string, Card>(), openByRoot = new Map<string, Card>();
  const limits = emptyLimits();
  const timers = new Set<NodeJS.Timeout>();
  let inFlight = false, lastScreenLockAt = -Infinity, syncing: Promise<void> | null = null, again = false;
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
    if (openByRoot.get(card.root) === card) openByRoot.delete(card.root);
    if (status === "approved" || status === "denied") later(() => card.abort.abort(), CLOSE_AFTER_FINAL_MS);
    else card.abort.abort();
  }
  function describe(card: Card) {
    if (card.status === "approved") return { title: `Разблокировано на ${card.approvedHours} ч` };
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
    if (row.wrong % PER_CARD_LIMIT === 0) row.frozenUntilMs = at + FREEZE_MS;
    limits.requests[card.requestId] = row;
    limits.wrong.push(`${at}.${randomToken(6)}`);
    const pause = pausedUntil(at);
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
      return row ? { title: sanitize(row.title ?? "", 80), row } : { title: "", row: null };
    } catch {
      return { title: "", row: null };
    }
  }
  // The push plugin pushes on interaction.pending by itself, except for hidden threads and threads
  // already read (BB Desktop left open on it). Then one explicit push goes out, unless muted.
  async function fallbackPush(card: Card, title: string) {
    await sleep(deps.pushCheckDelayMs ?? 5_000);
    if (card.status !== "open" || limits.pushed[card.requestId]) return;
    const { title: threadName, row } = await threadTitle(card.root);
    if (!row) return;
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
    limits.pushed[card.requestId] = now();
    await saveLimits();
    await send({ title: threadName || "BB", body: title, threadId: card.root });
  }
  async function open(req: HarnessLockRequest) {
    const at = now(), card: Card = {
      cardId: randomToken(16),
      root: req.threadId,
      requestId: req.id,
      display: { threadTitle: "", tool: sanitize(req.tool, 60), summary: sanitize(req.summary, 200) },
      openedAtMs: at,
      expiresAtMs: req.createdAtMs + REQUEST_TTL_MS,
      abort: new AbortController(),
      key: null,
      keying: null,
      status: "open",
      approvedHours: null,
    };
    limits.carded[req.id] = at;
    limits.lastCardAt[req.threadId] = at;
    await saveLimits();
    cards.set(card.cardId, card);
    openByRoot.set(card.root, card);
    card.display.threadTitle = (await threadTitle(card.root)).title;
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
  function reconcileCard(card: Card, pending: Map<string, HarnessLockRequest>) {
    if (card.status !== "open") return;
    if (now() >= card.expiresAtMs) finish(card, "expired");
    else if (pending.get(card.root)?.id !== card.requestId) finish(card, "stale");
  }
  async function syncOnce() {
    const mode = deps.mode(), pending = readPendingHarnessRequests({ ...deps.paths, nowMs: now() });
    for (const [id, c] of cards) if (c.status !== "open" && now() > c.expiresAtMs + GLOBAL_WINDOW_MS) cards.delete(id);
    for (const card of [...openByRoot.values()]) {
      if (mode === "off") finish(card, "stale");
      else reconcileCard(card, pending);
    }
    if (mode === "off" || !pending.size || !resolveHelper()) return;
    await loadLimits();
    let locked: boolean | null | undefined;
    for (const req of pending.values()) {
      const at = now();
      if (limits.carded[req.id] || openByRoot.has(req.threadId)) continue;
      if (req.createdAtMs + REQUEST_TTL_MS - at < MIN_CARD_LIFE_MS) continue;
      if (at - (limits.lastCardAt[req.threadId] ?? -Infinity) < ROOT_CARD_INTERVAL_MS) continue;
      if (mode === "away" && at - req.createdAtMs < AWAY_GRACE_MS) {
        locked ??= await screen.isLocked();
        if (locked !== true) continue;
      }
      await open(req);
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
    reconcileCard(card, readPendingHarnessRequests({ ...deps.paths, nowMs: now() }));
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
    await loadLimits();
    const limit = limitView(c);
    if (c.status === "open" && !limit.frozenUntilMs && !limit.pausedUntilMs) await ensureKey(c);
    const key = c.status === "open" && c.key && !limit.frozenUntilMs && !limit.pausedUntilMs
      ? { spki: c.key.spki, nonce: c.key.nonce }
      : null;
    return {
      status: c.status, requestId: c.requestId, display: c.display, key, ...limit,
      expiresAtMs: c.expiresAtMs, approvedHours: c.approvedHours,
    };
  }

  async function attempt(
    input: { cardId: string; requestId: string; nonce: string; hours: 2 | 12; ct: string },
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
    await loadLimits();
    if (frozenUntil(c.requestId)) return reply("frozen");
    if (pausedUntil()) return reply("paused");
    if (inFlight || authorizing.has(c.root)) return reply("busy");
    const helper = resolveHelper();
    if (!helper) return reply("helper_missing");
    const key = c.key;
    if (!key || !sameText(key.nonce, input.nonce)) return reply("stale");
    inFlight = true;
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
      reconcileCard(c, readPendingHarnessRequests({ ...deps.paths, nowMs: now() }));
      if (c.status !== "open") return reply(c.status === "expired" ? "expired" : "stale");
      const { outcome } = await runSudo({ helper, root: c.root, requestId: c.requestId, hours: input.hours, password });
      password = null; // The runner zeroed it.
      if (outcome === "approved") {
        c.approvedHours = input.hours;
        try {
          await dismissHarnessRequestWithRetry(c.root, requestsPath, c.requestId);
        } catch {
          // The grant is live; the hook and the tracker drop the request on their next read.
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
      inFlight = false;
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
    await dismissHarnessRequestWithRetry(c.root, requestsPath, c.requestId);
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
    },
    /** Test and diagnostics view; never exposes keys. */
    get cards() {
      return [...cards.values()].map(({ cardId, root, requestId, status, expiresAtMs }) => ({ cardId, root, requestId, status, expiresAtMs }));
    },
  };
}
