import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { type FSWatcher, watch } from "node:fs";
import { basename, dirname } from "node:path";
import { z } from "zod";
import {
  ACTION_CLASS_BADGE,
  type ActionGateRequest,
  DEFAULT_REQUESTS_PATH,
  type HarnessPaths,
  readPendingActionRequests,
  readPendingHarnessRequests,
  toActionGateInteraction,
  toHarnessLockInteraction,
} from "./harness-lock.ts";
import { resolveActionGrantHelper } from "./helper.ts";
import { type IslandInteraction, normalizeInteraction, type Pending } from "./interactions.ts";
import { REMOTE_RENDERER_ID } from "./remote-approve.ts";

// The remote Harness Lock card is island's own form on the root thread. The notch already shows
// that request as its Touch ID card, so the form must not become a second card, alert or sound.
export function isOwnRemoteCard(p: Pending) {
  return p.origin?.kind === "plugin" && p.origin.pluginId === "island" && p.origin.rendererId === REMOTE_RENDERER_ID;
}
import {
  type ActivityKind,
  blankDetail,
  type Detail,
  type Listed,
  providerName,
  readDetails,
  snippet,
} from "./thread-details.ts";

const priorities = [
  "needs_plan",
  "needs_approval",
  "needs_answer",
  "failed",
  "running",
  "done_unread",
  "idle",
] as const;
export type IslandStatus = typeof priorities[number];
export interface Subtask {
  id: string;
  title: string;
  provider: string;
  providerName: string;
  model: string;
  status: IslandStatus;
  activityKind: ActivityKind;
  activityLine: string;
}
export interface IslandThread
  extends
    Omit<Detail, "requestId">,
    Omit<Subtask, "provider" | "providerName" | "model" | "activityLine" | "activityKind"> {
  provider: string;
  providerName: string;
  projectId: string;
  projectName: string;
  isUnread: boolean;
  startedAtMs: number | null;
  updatedAtMs: number;
  failedTurnRequestId: string | null;
  interactions: IslandInteraction[];
  subtasks: Subtask[];
}
export type IslandAlert = {
  id: number;
  threadId: string;
  projectName: string;
  threadTitle: string;
  kind: "approval" | "question" | "plan" | "completed" | "error";
  summary: string;
  createdAtMs: number;
};
export class AlertRing {
  items: IslandAlert[] = [];
  private next = Date.now();
  private keys = new Set<string>();
  push(key: string, data: Omit<IslandAlert, "id">) {
    if (this.keys.has(key)) return false;
    this.keys.add(key);
    if (this.keys.size > 1024) this.keys.delete(this.keys.values().next().value!);
    this.items = [...this.items.slice(-47), { ...data, id: ++this.next }];
    return true;
  }
}
const recentMs = 24 * 3600 * 1000;
type StateRow = Pick<
  Listed,
  "status" | "statusChangedAt" | "latestAttentionAt" | "lastReadAt" | "hasPendingInteraction"
>;
// `waiting`: the turn ended but the thread still has async work in flight (see asyncWait), so it is
// still running from the user's point of view, not done.
export function classify(
  row: StateRow,
  pending: IslandInteraction[],
  now = Date.now(),
  waiting = false,
): IslandStatus {
  if (pending[0]?.rawKind === "harness_lock" || pending[0]?.rawKind === "action_gate") return "needs_approval";
  if (pending.some((i) => i.kind === "plan")) return "needs_plan";
  if (pending.some((i) => i.kind === "approval")) return "needs_approval";
  if (pending.length || row.hasPendingInteraction) return "needs_answer";
  const unread = row.latestAttentionAt > (row.lastReadAt ?? 0);
  if (row.status === "error" && (unread || now - row.statusChangedAt < recentMs)) return "failed";
  if (row.status === "active" || row.status === "starting" || row.status === "stopping") {
    return "running";
  }
  if (row.status === "idle" && waiting) return "running";
  if (row.status === "idle" && unread && now - row.latestAttentionAt < recentMs) {
    return "done_unread";
  }
  return "idle";
}
export function orderThreads<T extends { id: string; status: IslandStatus; updatedAtMs: number }>(
  rows: T[],
  idleCap: number,
) {
  let idle = 0;
  return rows.sort((a, b) =>
    priorities.indexOf(a.status) - priorities.indexOf(b.status) || b.updatedAtMs - a.updatedAtMs ||
    a.id.localeCompare(b.id)
  )
    .filter((t) => t.status !== "idle" || ++idle <= idleCap);
}

export interface WaitRun {
  name: string;
  phase: string | null;
}
export interface WaitTask {
  description: string;
  taskStatus: string;
}
export interface WaitSignals {
  activity?: Partial<Listed["activity"]> | null;
  queuedWork?: string | null;
  runs?: WaitRun[];
  tasks?: WaitTask[];
  activeChildren?: number;
}
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** What an idle thread is still waiting on (a status line), or null when nothing is in flight. */
export function asyncWait(s: WaitSignals): string | null {
  const runs = s.runs ?? [];
  if (runs.length) {
    const run = runs[0];
    const line = run.phase ? `${run.name} · ${run.phase}` : run.name;
    return snippet(line + (runs.length > 1 ? ` +${runs.length - 1}` : ""), 140);
  }
  const live = (s.tasks ?? []).filter((t) => t.taskStatus === "running" || t.taskStatus === "pending");
  if (live.length === 1) return snippet("Waiting on " + (live[0].description || "a background task"), 140);
  if (live.length > 1) return plural(live.length, "background task");
  const a = s.activity ?? {};
  const flows = a.activeWorkflowCount ?? 0;
  const background = (a.activeBackgroundAgentCount ?? 0) + (a.activeBackgroundCommandCount ?? 0);
  if (flows > 0) return flows === 1 ? "Workflow running" : `${flows} workflows running`;
  if (background > 0) return background === 1 ? "Waiting on a background task" : plural(background, "background task");
  if ((s.activeChildren ?? 0) > 0) return "Waiting on " + plural(s.activeChildren!, "subtask");
  if (s.queuedWork === "waiting") return "Queued next turn";
  return null;
}
type ChimeRow = Pick<
  Listed,
  | "status"
  | "visibility"
  | "archivedAt"
  | "deletedAt"
  | "latestAttentionAt"
  | "lastReadAt"
  | "hasPendingInteraction"
  | "parentThreadId"
  | "lifecycleOwnerThreadId"
  | "originPluginId"
>;
/**
 * The "completed" chime is for a finished result the user should look at. Requests (approval, question,
 * plan) and failures alert on their own; orchestrated child threads never chime.
 */
export function shouldChime(c: { row: ChimeRow; pending: number; wait: string | null; reply: string }) {
  const r = c.row;
  return visible(r) && r.status === "idle" && r.latestAttentionAt > (r.lastReadAt ?? 0) &&
    !r.hasPendingInteraction && c.pending === 0 && c.wait == null && c.reply.trim().length > 0 &&
    r.parentThreadId == null && r.lifecycleOwnerThreadId == null && r.originPluginId !== "workflows";
}

type Settings = { maxIdleThreads: number; showContextUsage: boolean; showSubtasks: boolean };
type EventThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
interface Entry {
  row: Listed;
  version: number;
  seq: number;
  detail: Detail;
  cards: IslandInteraction[];
  checked: string;
  items: Pending[];
  descendants: string[];
  /** Durable BB workflow runs started from this thread, and its live background tasks. */
  runs: WaitRun[];
  tasks: WaitTask[];
  waitCheckedAt: number;
  wait: string | null;
  /** Last assistant text of the current turn from the idle event: null when no event was seen. */
  reply: string | null;
  turn: number;
}
const visible = (r: Pick<Listed, "visibility" | "archivedAt" | "deletedAt">) =>
  r.visibility === "visible" && r.archivedAt == null && r.deletedAt == null;
const active = (r: Listed) => r.status === "active" || r.status === "starting";
const titleOf = (r: Listed) => snippet(r.title || r.titleFallback || "Untitled thread", 200);
const stub = (row: Listed): Entry => ({
  row,
  version: 0,
  seq: 0,
  detail: blankDetail(),
  cards: [],
  items: [],
  checked: "",
  descendants: [],
  runs: [],
  tasks: [],
  waitCheckedAt: 0,
  wait: null,
  reply: null,
  turn: 0,
});
// The part of the workflows plugin's `workflowActiveRuns` output we read: queued and running durable
// runs whose origin is the thread (the same call its own run card makes).
const workflowActiveRunsSchema = z.object({
  runs: z.array(z.object({ id: z.string(), name: z.string(), currentPhase: z.string().nullish() })),
});
const settleMs = { completed: 2500, error: 1500 };
const waitTtlMs = 8000;
const rpcTimeoutMs = 2000;
const withTimeout = <T>(work: () => Promise<T>, fallback: T): Promise<T> =>
  Promise.race([
    Promise.resolve().then(work).catch(() => fallback),
    new Promise<T>((done) => setTimeout(() => done(fallback), rpcTimeoutMs).unref?.()),
  ]);

export function createTracker(
  bb: BbPluginApi,
  settings: () => Settings,
  changed: () => void,
  harness: HarnessPaths & { resolveActionHelper?: () => string | null } = {},
) {
  const resolveActionHelper = harness.resolveActionHelper ?? (() => resolveActionGrantHelper());
  const api = bb.sdk.threads,
    entries = new Map<string, Entry>(),
    projects = new Map<string, string>();
  const ring = new AlertRing(), tombstones = new Map<string, number>();
  let threads: IslandThread[] = [], digest = "", epoch = 0, ready = false, enabled = false;
  let lastError: string | null = null;
  let controller = new AbortController(),
    timer: NodeJS.Timeout | undefined,
    debounce: NodeJS.Timeout | undefined;
  let reconciling: Promise<void> | null = null,
    updating: Promise<void> | null = null,
    dirty = false;
  const settles = new Map<string, NodeJS.Timeout>();
  let requestWatcher: FSWatcher | undefined, requestTimer: NodeJS.Timeout | undefined;
  function watchRequests() {
    const path = harness.requestsPath ?? DEFAULT_REQUESTS_PATH;
    // Watch the parent: the hook replaces the file atomically on each request.
    try {
      requestWatcher = watch(dirname(path), (_, name) => {
        if (!enabled || (name && name !== basename(path)) || requestTimer) return;
        requestTimer = setTimeout(() => {
          requestTimer = undefined;
          publish();
          void reconcile();
        }, 100);
      });
      requestWatcher.on("error", () => requestWatcher?.close());
    } catch {
      // The periodic reconciliation also covers a missing directory or a lost watcher.
    }
  }
  let runsDownUntil = 0;
  function activeChildren(e: Entry) {
    return e.descendants.filter((id) => {
      const c = entries.get(id);
      return c != null && (active(c.row) || c.row.status === "stopping" || c.row.hasPendingInteraction);
    }).length;
  }
  function waitOf(e: Entry) {
    if (e.row.status !== "idle") return null;
    return asyncWait({
      activity: e.row.activity,
      queuedWork: e.row.queuedWork,
      runs: e.runs,
      tasks: e.tasks,
      activeChildren: activeChildren(e),
    });
  }
  function project(row: Listed) {
    return projects.get(row.projectId) ?? "Project";
  }
  function alert(e: Entry, kind: IslandAlert["kind"], key: string, summary: string) {
    if (!ready || !visible(e.row)) return;
    if (
      ring.push(e.row.id + "/" + key, {
        threadId: e.row.id,
        projectName: project(e.row),
        threadTitle: titleOf(e.row),
        kind,
        summary: snippet(summary),
        createdAtMs: Date.now(),
      })
    ) changed();
  }
  function publish() {
    if (!enabled) return;
    const now = Date.now(), requests = readPendingHarnessRequests({ ...harness, nowMs: now });
    const actionsByThread = new Map<string, ActionGateRequest[]>();
    if (resolveActionHelper()) {
      for (const act of readPendingActionRequests({ ...harness, nowMs: now }).values()) {
        const list = actionsByThread.get(act.threadId) ?? [];
        list.push(act);
        actionsByThread.set(act.threadId, list);
      }
    }
    const build = (e: Entry, interactions: IslandInteraction[], status: IslandStatus): IslandThread => {
      const r = e.row, { requestId, ...detail } = e.detail;
      const subs = settings().showSubtasks
        ? e.descendants.map((id) => entries.get(id)).filter((x): x is Entry => Boolean(x))
          .filter((c) =>
            active(c.row) || c.row.hasPendingInteraction || Date.now() - c.row.updatedAt < recentMs
          )
          .sort((a, b) =>
            Number(active(b.row)) - Number(active(a.row)) || b.row.updatedAt - a.row.updatedAt
          ).slice(0, 12)
          .map((c) => {
            const status = classify(c.row, c.cards);
            return {
              id: c.row.id,
              title: titleOf(c.row),
              provider: c.row.providerId,
              providerName: providerName(c.row.providerId),
              model: c.detail.model,
              status,
              activityKind: status === "running" ? c.detail.activityKind : "idle",
              activityLine: c.detail.activityLine,
            };
          })
        : [];
      const waiting = status === "running" && r.status === "idle";
      return {
        ...detail,
        id: r.id,
        title: titleOf(r),
        projectId: r.projectId,
        projectName: project(r),
        provider: r.providerId,
        providerName: providerName(r.providerId),
        status,
        // Waiting on a workflow, a background task or a subtask reads as a soft, thinking kind of busy.
        activityKind: waiting ? "exploring" : status === "running" ? detail.activityKind : "idle",
        activityLine: waiting ? e.wait ?? detail.activityLine : detail.activityLine,
        isUnread: r.latestAttentionAt > (r.lastReadAt ?? 0),
        startedAtMs: active(r) ? r.statusChangedAt : null,
        updatedAtMs: r.updatedAt,
        errorMessage: r.status === "error" ? detail.errorMessage : "",
        failedTurnRequestId: r.status === "error" ? requestId : null,
        contextUsage: settings().showContextUsage ? detail.contextUsage : null,
        subtasks: subs,
        interactions,
      };
    };
    const shown = [...entries.values()].filter((e) => visible(e.row));
    for (const e of shown) {
      const wait = waitOf(e);
      // Async work just ended on an idle thread that the user has not read: verify it and chime once.
      if (e.wait != null && wait == null) scheduleSettle(e, "completed");
      e.wait = wait;
    }
    const selected = orderThreads(
      shown.map((e) => {
        // Keep SDK cards intact so a dismissal or expiry takes effect on the next publish.
        const req = requests.get(e.row.id);
        const actions = actionsByThread.get(e.row.id) ?? [];
        const local: IslandInteraction[] = [];
        if (req) {
          if (!e.cards.some((card) => card.id === req.id)) local.push(toHarnessLockInteraction(req));
          alert(e, "approval", req.id, `Замок харнесса: ${req.summary}`);
        }
        for (const act of actions) {
          if (!e.cards.some((card) => card.id === act.id)) local.push(toActionGateInteraction(act));
          alert(e, "approval", act.id, `[${ACTION_CLASS_BADGE[act.actionClass]}] ${act.summary}`);
        }
        const interactions = local.length ? [...local, ...e.cards] : e.cards;
        return {
          id: e.row.id,
          entry: e,
          interactions,
          status: classify(e.row, interactions, now, e.wait != null),
          updatedAtMs: e.row.updatedAt,
        };
      }),
      settings().maxIdleThreads,
    );
    const next = selected.map((t) => build(t.entry, t.interactions, t.status));
    const key = JSON.stringify(next);
    if (key !== digest) {
      digest = key;
      threads = next;
      changed();
    }
  }
  // A finished turn or a failure is not announced at once. The thread may still be waiting on a workflow,
  // a background task, a subtask or a queued turn, or BB may already be retrying; the settle check reads
  // fresh state first and alerts only when there really is something for the user.
  function noteState(e: Entry, prev: Listed) {
    if (!visible(e.row)) return;
    if (active(e.row)) cancelSettle(e.row.id);
    if (e.row.status === "idle" && active(prev)) scheduleSettle(e, "completed");
    if (e.row.status === "error" && prev.status !== "error") scheduleSettle(e, "error");
    if ((e.row.lastReadAt ?? 0) >= e.row.latestAttentionAt && e.row.status !== "error") cancelSettle(e.row.id);
  }
  function cancelSettle(id: string) {
    const pending = settles.get(id);
    if (pending) clearTimeout(pending);
    settles.delete(id);
  }
  function scheduleSettle(e: Entry, kind: "completed" | "error") {
    if (!enabled) return;
    const id = e.row.id, turn = e.turn, key = (kind === "completed" ? "settle/" : "fail/") + e.row.statusChangedAt;
    cancelSettle(id);
    settles.set(
      id,
      setTimeout(() => {
        settles.delete(id);
        void verifySettle(id, kind, key, turn).catch(() => {});
      }, settleMs[kind]),
    );
  }
  async function freshRow(id: string, signal: AbortSignal) {
    const rows = await withTimeout(
      () => api.list({ threadIds: [id], includeHidden: true, archived: false, limit: 1, signal }),
      null,
    );
    return rows == null ? undefined : rows.find((r) => r.id === id) ?? null;
  }
  async function verifySettle(id: string, kind: "completed" | "error", key: string, turn: number) {
    const signal = controller.signal, e = entries.get(id);
    if (!enabled || !e || e.turn !== turn) return;
    const fresh = await freshRow(id, signal);
    if (signal.aborted || entries.get(id) !== e || e.turn !== turn) return;
    if (fresh === null) return; // archived or deleted meanwhile
    if (fresh) e.row = { ...e.row, ...fresh };
    if (kind === "error") {
      // A retry BB queued (or already started) is not worth a failure ping.
      if (e.row.status === "error" && e.row.queuedWork !== "waiting") {
        alert(e, "error", key, e.detail.errorMessage || "Turn failed");
      }
      publish();
      return;
    }
    if (e.row.status !== "idle") return;
    let pending = e.cards.length;
    if (e.row.hasPendingInteraction) {
      const items = await withTimeout(() => api.interactions.list({ threadId: id, signal }), null);
      pending = items == null ? 1 : items.filter((x) => x.status === "pending" && !isOwnRemoteCard(x)).length;
    }
    await Promise.all([readWaits(e, signal, true), readFamily([id], signal)]);
    if (signal.aborted || entries.get(id) !== e || e.turn !== turn) return;
    e.wait = waitOf(e);
    if (readPendingHarnessRequests(harness).has(id)) pending++;
    if (resolveActionHelper()) {
      for (const act of readPendingActionRequests(harness).values()) {
        if (act.threadId === id) pending++;
      }
    }
    const reply = e.reply ?? e.detail.lastAssistantPreview;
    if (shouldChime({ row: e.row, pending, wait: e.wait, reply })) alert(e, "completed", key, reply || "Turn completed");
    publish();
  }
  async function readRuns(id: string): Promise<WaitRun[]> {
    if (Date.now() < runsDownUntil) return [];
    const out = await withTimeout(
      () =>
        bb.sdk.plugins.callRpc({
          pluginId: "workflows",
          method: "workflowActiveRuns",
          input: { threadId: id },
          outputSchema: workflowActiveRunsSchema,
        }),
      null,
    );
    // Workflows plugin absent, disabled or slow: fail open and back off for a minute.
    if (out == null) {
      runsDownUntil = Date.now() + 60_000;
      return [];
    }
    return out.runs.map((r) => ({ name: snippet(r.name, 80), phase: r.currentPhase ? snippet(r.currentPhase, 60) : null }));
  }
  async function readWaits(e: Entry, signal: AbortSignal, force = false) {
    if (!force && Date.now() - e.waitCheckedAt < waitTtlMs) return;
    e.waitCheckedAt = Date.now();
    const id = e.row.id, a = e.row.activity;
    const background = (a?.activeBackgroundAgentCount ?? 0) + (a?.activeBackgroundCommandCount ?? 0);
    const [runs, tasks] = await Promise.all([
      readRuns(id),
      background > 0
        ? withTimeout(
          () => api.experimental_backgroundTasks.list({ threadId: id, signal }).then((x) => x.backgroundTasks),
          [] as WaitTask[],
        )
        : Promise.resolve([] as WaitTask[]),
    ]);
    if (signal.aborted || entries.get(id) !== e) return;
    e.runs = runs;
    e.tasks = tasks.map((t) => ({ description: snippet(t.description, 100), taskStatus: t.taskStatus }));
  }
  // Idle threads that could be waiting: anything touched in the last six hours, plus any thread that was
  // waiting last time. Cached for a few seconds each and read three at a time, so idle stays cheap.
  async function refreshWaits(signal: AbortSignal) {
    const cutoff = Date.now() - 6 * 3600 * 1000;
    const queue = [...entries.values()].filter((e) =>
      visible(e.row) && e.row.status === "idle" &&
      (e.row.updatedAt > cutoff || e.runs.length > 0 || e.tasks.length > 0) &&
      Date.now() - e.waitCheckedAt >= waitTtlMs
    );
    let cursor = 0;
    async function work() {
      while (cursor < queue.length && !signal.aborted) await readWaits(queue[cursor++], signal).catch(() => {});
    }
    await Promise.all([work(), work(), work()]);
  }
  // Descendants (hidden workers included) for the given roots, with their current rows.
  async function readFamily(roots: string[], signal: AbortSignal, known?: Set<string>, since?: number) {
    const referenced = new Set<string>();
    for (let i = 0; i < roots.length; i += 100) {
      const batch = roots.slice(i, i + 100);
      const family = await withTimeout(
        () => api.experimental_listDescendants({ threadIds: batch, includeHidden: true, includeArchived: false, signal }),
        null,
      );
      if (signal.aborted || family == null) return null;
      for (const f of family.threads) {
        const e = entries.get(f.threadId);
        if (e) e.descendants = f.descendantIds;
        f.descendantIds.forEach((id) => referenced.add(id));
      }
    }
    const missing = [...referenced].filter((id) => !known?.has(id));
    for (let i = 0; i < missing.length; i += 100) {
      const batch = missing.slice(i, i + 100);
      const sub = await withTimeout(
        () => api.list({ threadIds: batch, includeHidden: true, archived: false, limit: 100, signal }),
        null,
      );
      if (signal.aborted || sub == null) return null;
      const returned = new Set(sub.map((r) => r.id));
      for (const id of batch) {
        if (!returned.has(id) && entries.get(id)?.row.visibility === "hidden") entries.delete(id);
      }
      for (const r of sub) {
        if (!tombstones.has(r.id) && (since == null || (entries.get(r.id)?.version ?? -1) <= since)) upsert(r);
      }
    }
    return referenced;
  }
  function upsert(r: Listed, fromEvent = false) {
    let e = entries.get(r.id);
    if (!e) {
      e = stub(r);
      entries.set(r.id, e);
    } else {
      const prev = e.row;
      e.row = r;
      if (active(r) && !active(prev)) {
        e.detail = blankDetail();
        e.checked = "";
        e.reply = null;
        e.turn++;
      }
      noteState(e, prev);
    }
    if (fromEvent) e.version = ++epoch;
    return e;
  }
  function remove(id: string) {
    cancelSettle(id);
    tombstones.set(id, ++epoch);
    entries.delete(id);
    publish();
  }
  function eventRow(
    row: EventThread,
    extra: {
      pending?: Pending;
      sequence?: number;
      preview?: string | null;
      error?: string | null;
    } = {},
  ) {
    if (!enabled || tombstones.has(row.id)) return;
    if (extra.pending && isOwnRemoteCard(extra.pending)) extra = { ...extra, pending: undefined };
    if (row.archivedAt != null || row.deletedAt != null) {
      remove(row.id);
      return;
    }
    const old = entries.get(row.id);
    if (old && extra.preview) old.detail.lastAssistantPreview = snippet(extra.preview);
    if (old && extra.error) old.detail.errorMessage = snippet(extra.error);
    const e = upsert(
      {
        ...old?.row,
        ...row,
        activity: old?.row.activity ??
          {
            activeBackgroundAgentCount: row.activeBackgroundAgentCount,
            activeBackgroundCommandCount: 0,
            activePlanModeCount: 0,
            activeWorkflowCount: 0,
          },
        hasPendingInteraction: extra.pending ? true : old?.row.hasPendingInteraction ?? false,
        statusChangedAt: row.status === old?.row.status ? old.row.statusChangedAt : row.updatedAt,
      } as Listed,
      true,
    );
    if (extra.pending && extra.pending.status === "pending") {
      const item = extra.pending, card = normalizeInteraction(item);
      e.items = [...e.items.filter((p) => p.id !== item.id), item];
      e.cards = [...e.cards.filter((c) => c.id !== item.id), card];
      alert(
        e,
        card.kind === "generic" ? "question" : card.kind,
        item.id,
        card.questions[0]?.prompt || card.subtitle || card.title,
      );
    }
    if (extra.sequence !== undefined) e.seq = Math.max(e.seq, extra.sequence);
    if (extra.preview !== undefined) e.reply = snippet(extra.preview);
    if (extra.preview) e.detail.lastAssistantPreview = snippet(extra.preview);
    if (extra.error) e.detail.errorMessage = snippet(extra.error);
    publish();
    schedule();
  }
  function schedule() {
    dirty = true;
    if (debounce || !enabled) return;
    debounce = setTimeout(() => {
      debounce = undefined;
      void enrich();
    }, 550);
  }
  async function refreshOne(id: string, signal: AbortSignal) {
    const e = entries.get(id);
    if (!e || signal.aborted) return;
    const r = e.row, cfg = settings(), stamp = e.seq || r.updatedAt;
    // UI metadata updates and read receipts do not invalidate the expensive timeline reads.
    const key = [
      stamp,
      r.updatedAt,
      r.status,
      r.statusChangedAt,
      cfg.showContextUsage,
      r.hasPendingInteraction,
      r.activity.activeBackgroundAgentCount,
      r.activity.activeBackgroundCommandCount,
    ].join("/");
    if (e.checked === key) return;
    let items = e.items;
    if (r.hasPendingInteraction || items.length) {
      items = (await api.interactions.list({ threadId: id, signal })).filter((x) =>
        x.status === "pending" && !isOwnRemoteCard(x)
      );
      if (entries.get(id) !== e || signal.aborted) return;
      if (
        e.items.some((old) => old.createdAt > Math.max(0, ...items.map((p) => p.createdAt))) &&
        e.row !== r
      ) return;
      const old = e.items;
      e.items = items;
      e.cards = items.map((p) => normalizeInteraction(p));
      e.row.hasPendingInteraction = Boolean(items.length);
      for (const p of items.filter((p) => !old.some((prior) => prior.id === p.id))) {
        const c = normalizeInteraction(p);
        alert(
          e,
          c.kind === "generic" ? "question" : c.kind,
          p.id,
          c.questions[0]?.prompt || c.title,
        );
      }
    }
    const { details, interactions } = await readDetails(
      api,
      r,
      items,
      cfg.showContextUsage,
      signal,
    );
    if (
      entries.get(id) !== e || signal.aborted || e.row.status !== r.status || e.items !== items ||
      e.row.statusChangedAt !== r.statusChangedAt
    ) return;
    e.detail = {
      ...details,
      lastAssistantPreview: details.lastAssistantPreview || e.detail.lastAssistantPreview,
      errorMessage: details.errorMessage || e.detail.errorMessage,
      requestId: r.status === "error"
        ? (e.detail.requestId ?? details.requestId)
        : details.requestId,
    };
    e.cards = interactions;
    e.checked = key;
  }
  function enrich(): Promise<void> {
    if (!enabled) return Promise.resolve();
    if (updating) {
      dirty = true;
      return updating;
    }
    dirty = false;
    publish();
    const ids = new Set(threads.map((t) => t.id));
    for (const t of threads) for (const child of t.subtasks) ids.add(child.id);
    const queue = [...ids], signal = controller.signal;
    let cursor = 0;
    async function work() {
      while (cursor < queue.length && !signal.aborted) {
        const id = queue[cursor++];
        try {
          await refreshOne(id, signal);
        } catch {
          if (!signal.aborted) lastError = "Thread details temporarily unavailable";
        }
      }
    }
    updating = Promise.all([work(), work(), work()]).then(() => refreshWaits(signal)).then(() => {
      publish();
    }).finally(() => {
      updating = null;
      if (dirty && enabled) schedule();
    });
    return updating;
  }
  async function listAll(signal: AbortSignal) {
    const rows: Listed[] = [];
    for (let offset = 0;; offset += 100) {
      const page = await api.list({
        limit: 100,
        offset,
        archived: false,
        includeHidden: false,
        signal,
      });
      rows.push(...page);
      if (page.length < 100) return rows;
    }
  }
  async function sync() {
    const signal = controller.signal, startEpoch = epoch;
    const [rows, names] = await Promise.all([
      listAll(signal),
      bb.sdk.projects.list({ includePersonal: true, signal }),
    ]);
    if (signal.aborted) return;
    for (const p of names) projects.set(p.id, p.name);
    const found = new Set(rows.map((r) => r.id));
    for (const r of rows) {
      if (
        (tombstones.get(r.id) ?? -1) > startEpoch || (entries.get(r.id)?.version ?? -1) > startEpoch
      ) continue;
      upsert(r);
    }
    for (const [id, e] of entries) {
      if (visible(e.row) && !found.has(id) && e.version <= startEpoch) entries.delete(id);
    }
    for (const [id, v] of tombstones) if (v <= startEpoch) tombstones.delete(id);
    // The list flag survives restarts; repeat pending reads even when the last event sequence did not move.
    for (const e of entries.values()) {
      if (e.row.hasPendingInteraction || e.items.length) e.checked = "";
    }
    publish();
    // Descendants are always read: a running subtask keeps its parent busy even when the list hides them.
    if (threads.length) {
      const referenced = await readFamily(threads.map((t) => t.id), signal, found, startEpoch);
      if (signal.aborted) return;
      if (referenced) {
        for (const [id, e] of entries) {
          if (e.row.visibility === "hidden" && !referenced.has(id) && e.version <= startEpoch) {
            entries.delete(id);
          }
        }
      }
    }
    lastError = null;
    await enrich();
    if (!signal.aborted && !ready) {
      ready = true;
      publish();
    }
  }
  function reconcile(): Promise<void> {
    if (!enabled) return Promise.resolve();
    return reconciling ??= sync().catch(() => {
      if (enabled) lastError = "Thread reconciliation temporarily unavailable";
    }).finally(() => {
      reconciling = null;
    });
  }

  bb.events.on("thread.created", ({ thread }) => eventRow(thread));
  bb.events.on("thread.active", ({ thread }) => eventRow(thread));
  bb.events.on(
    "thread.idle",
    ({ thread, lastAssistantText }) => eventRow(thread, { preview: lastAssistantText }),
  );
  bb.events.on("thread.failed", ({ thread, error }) => eventRow(thread, { error }));
  bb.events.on("thread.archived", ({ thread }) => {
    if (enabled) remove(thread.id);
  });
  bb.events.on("thread.deleted", ({ thread }) => {
    if (enabled) remove(thread.id);
  });
  bb.events.on("thread.unarchived", ({ thread }) => {
    tombstones.delete(thread.id);
    eventRow(thread);
  });
  bb.events.on(
    "interaction.pending",
    ({ thread, interaction }) => eventRow(thread, { pending: interaction }),
  );
  bb.events.on(
    "experimental_thread.events",
    ({ thread, sequence }) => eventRow(thread, { sequence }),
  );
  bb.events.on("experimental_thread.read", ({ thread }) => eventRow(thread));
  bb.events.on("experimental_thread.settled", (ev) => {
    if (!enabled) return;
    if (ev.outcome === "archived" || ev.outcome === "deleted") remove(ev.thread.id);
    else {eventRow(
        ev.thread,
        ev.outcome === "completed"
          ? { preview: ev.lastAssistantText }
          : ev.outcome === "failed"
          ? { error: ev.error }
          : {},
      );}
  });
  bb.events.on("turn.failed", ({ threadId, requestId }) => {
    const e = entries.get(threadId);
    if (enabled && e) {
      e.detail.requestId = requestId;
      publish();
      schedule();
    }
  });
  return {
    async start() {
      if (enabled) return;
      enabled = true;
      controller = new AbortController();
      watchRequests();
      timer = setInterval(() => {
        void reconcile();
      }, 15000);
      await reconcile();
    },
    stop() {
      enabled = false;
      ready = false;
      controller.abort();
      requestWatcher?.close();
      requestWatcher = undefined;
      clearTimeout(requestTimer);
      requestTimer = undefined;
      clearInterval(timer);
      clearTimeout(debounce);
      debounce = undefined;
      dirty = false;
      for (const pending of settles.values()) clearTimeout(pending);
      settles.clear();
    },
    reconcile,
    get threads() {
      return threads;
    },
    get alerts() {
      return ring.items;
    },
    get lastError() {
      return lastError;
    },
  };
}
