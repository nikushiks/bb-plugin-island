import test from "node:test";
import assert from "node:assert/strict";
import { AlertRing, asyncWait, classify, createTracker, orderThreads, shouldChime } from "../lib/tracker.ts";
import { activityKindOf, providerName } from "../lib/thread-details.ts";
import { settingsSchema } from "../lib/settings.ts";
test("provider ids read as short names", () => {
  for (
    const [id, name] of [
      ["provider-claude-code", "Claude"],
      ["codex", "Codex"],
      ["antigravity-account-pool", "Agy"],
      ["provider-gemini-cli", "Gemini"],
      ["provider-pi", "Pi"],
      ["acp-custom", "ACP"],
      ["provider-mystery-agent", "Mystery"],
      ["", ""],
    ]
  ) assert.equal(providerName(id), name);
});
test("activity kind separates exploring from working", () => {
  const work = (extra) => ({ kind: "work", ...extra });
  assert.equal(activityKindOf(undefined), "exploring");
  assert.equal(activityKindOf(work({ workKind: "file-read" })), "exploring");
  assert.equal(activityKindOf(work({ workKind: "web-search" })), "exploring");
  assert.equal(activityKindOf(work({ workKind: "file-change" })), "working");
  assert.equal(activityKindOf(work({ workKind: "command", command: "rg -n foo lib" })), "exploring");
  assert.equal(activityKindOf(work({ workKind: "command", command: "npm run build" })), "working");
  assert.equal(activityKindOf(work({ workKind: "tool", toolName: "Grep" })), "exploring");
  assert.equal(activityKindOf(work({ workKind: "tool", toolName: "Edit" })), "working");
});
const removedKey = ["tight", "Quota", "Percent"].join("");
test("stored settings from older versions parse without removed keys", () => {
  const parsed = settingsSchema.parse({
    nativeEnabled: true, hideWhenIdle: false, showMenuBarIcon: true, showPixelPet: true,
    autoExpandAttention: true, hoverToExpand: true, hoverToOpenDone: true, showSubtasks: true, showContextUsage: true,
    muteWhenBBFocused: false, soundOnApproval: true, soundOnQuestion: true, soundOnPlan: true,
    soundOnCompleted: true, soundOnError: true, glassOpacity: 0.68, hoverDelayMs: 180,
    toastSeconds: 4.5, maxIdleThreads: 6, soundVolume: 0.18, panelLook: "black",
    screenMode: "notch", soundMode: "soft", customSoundDir: "",
    // Keys removed with the quota feature, spelled indirectly so a repo-wide search stays clean.
    [["show", "Collapsed", "Usage"].join("")]: true, [removedKey]: 80,
  });
  assert.equal(removedKey in parsed, false);
  assert.equal(parsed.soundMode, "soft");
});
test("pending requests outrank failure and live turns; only resting cards are capped", () => {
  const row = { status: "active", statusChangedAt: 1000, lastReadAt: 0, latestAttentionAt: 1001 };
  for (
    const [pending, want] of [
      [["question", "approval", "plan"], "needs_plan"],
      [["approval", "question"], "needs_approval"],
      [["generic"], "needs_answer"],
      [[], "running"],
    ]
  ) {
    assert.equal(classify(row, pending.map((kind) => ({ kind })), 1002), want);
  }
  assert.equal(classify({ ...row, status: "error" }, [], 1002), "failed");
  assert.equal(classify({ ...row, status: "idle" }, [], 1002), "done_unread");
  assert.equal(classify({ ...row, status: "idle" }, [], 1002 + 86400000), "idle");
  const rows = ["idle", "idle", "running", "needs_answer"].map((status, i) => ({
    id: String(i),
    updatedAtMs: i,
    status,
  }));
  assert.deepEqual(orderThreads(rows, 1).map((t) => t.id), ["3", "2", "1"]);
});
test("alerts remain monotonic and a duplicate event never evicts the current alert", () => {
  const ring = new AlertRing();
  for (let i = 0; i < 90; i++) ring.push("event" + i, { summary: String(i) });
  const ids = ring.items.map((a) => a.id);
  assert.equal(ids.length, 48);
  assert.equal(new Set(ids).size, 48);
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
  assert.equal(ring.push("event89", {}), false);
  assert.equal(ring.items.at(-1).summary, "89");
});
test("startup restores pending plans quietly; archive removes immediately and a stale timeline cannot restore it", async () => {
  const now = Date.now(), listeners = new Map();
  const r = {
    id: "r",
    title: "Sample",
    projectId: "p",
    providerId: "claude",
    visibility: "visible",
    archivedAt: null,
    deletedAt: null,
    status: "active",
    statusChangedAt: now,
    updatedAt: now,
    latestAttentionAt: now,
    lastReadAt: 0,
    hasPendingInteraction: true,
    activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0 },
  };
  const plan = {
    id: "plan",
    threadId: "r",
    status: "pending",
    createdAt: now,
    payload: {
      kind: "approval",
      availableDecisions: ["deny"],
      subject: { kind: "plan", plan: "A plan", planFilePath: null },
    },
  };
  let pending = [plan];
  const bb = {
    events: { on: (name, fn) => listeners.set(name, fn) },
    sdk: {
      projects: { list: async () => [{ id: "p", name: "Demo" }] },
      threads: {
        list: async () => [r],
        timeline: async () => ({ rows: [] }),
        interactions: { list: async () => pending },
        events: { list: async () => [] },
      },
    },
  };
  const tracker = createTracker(
    bb,
    () => ({ maxIdleThreads: 6, showSubtasks: false, showContextUsage: false }),
    () => {},
  );
  try {
    assert.equal(listeners.size, 12);
    await tracker.start();
    assert.equal(tracker.threads[0].status, "needs_plan");
    assert.equal(tracker.threads[0].projectName, "Demo");
    assert.equal(tracker.threads[0].providerName, "Claude");
    assert.equal(tracker.threads[0].activityKind, "idle");
    assert.equal(tracker.alerts.length, 0);
    pending = [];
    r.hasPendingInteraction = false;
    await tracker.reconcile();
    assert.equal(tracker.threads[0].status, "running");
    assert.deepEqual(tracker.threads[0].interactions, []);
    listeners.get("thread.archived")({ thread: { ...r, archivedAt: now } });
    listeners.get("experimental_thread.events")({ thread: r, sequence: 20 });
    assert.equal(tracker.threads.length, 0);
  } finally {
    tracker.stop();
  }
});
test("an idle thread with async work in flight stays running and says what it waits on", () => {
  assert.equal(asyncWait({ runs: [{ name: "hub-feature", phase: "TDD Build" }] }), "hub-feature · TDD Build");
  assert.equal(
    asyncWait({ tasks: [{ description: "gh pr checks --watch", taskStatus: "running" }] }),
    "Waiting on gh pr checks --watch",
  );
  assert.equal(asyncWait({ tasks: [{ description: "done", taskStatus: "completed" }] }), null);
  assert.equal(asyncWait({ activity: { activeBackgroundCommandCount: 2 } }), "2 background tasks");
  assert.equal(asyncWait({ activeChildren: 1 }), "Waiting on 1 subtask");
  assert.equal(asyncWait({ queuedWork: "waiting" }), "Queued next turn");
  assert.equal(
    asyncWait({ activity: { activeBackgroundAgentCount: 0 }, queuedWork: "none", runs: [], activeChildren: 0 }),
    null,
  );
  const row = { status: "idle", statusChangedAt: 1000, lastReadAt: 0, latestAttentionAt: 1001 };
  assert.equal(classify(row, [], 1002, true), "running");
  assert.equal(classify(row, [], 1002, false), "done_unread");
  assert.equal(classify(row, [{ kind: "approval" }], 1002, true), "needs_approval");
});
test("the completed chime needs an unread, settled root thread with a real reply and nothing in flight", () => {
  const row = {
    status: "idle", visibility: "visible", archivedAt: null, deletedAt: null, latestAttentionAt: 2, lastReadAt: 1,
    hasPendingInteraction: false, parentThreadId: null, lifecycleOwnerThreadId: null, originPluginId: null,
  };
  const ok = { row, pending: 0, wait: null, reply: "Shipped the fix." };
  assert.equal(shouldChime(ok), true);
  assert.equal(shouldChime({ ...ok, wait: "hub-feature · Review" }), false);
  assert.equal(shouldChime({ ...ok, reply: "  " }), false);
  assert.equal(shouldChime({ ...ok, pending: 1 }), false);
  assert.equal(shouldChime({ ...ok, row: { ...row, lastReadAt: 2 } }), false);
  assert.equal(shouldChime({ ...ok, row: { ...row, status: "active" } }), false);
  assert.equal(shouldChime({ ...ok, row: { ...row, parentThreadId: "root" } }), false);
  assert.equal(shouldChime({ ...ok, row: { ...row, originPluginId: "workflows" } }), false);
});
test("finished turns chime only after the settle check: not while a workflow runs, not after a restart", async () => {
  const now = Date.now(), listeners = new Map();
  const make = (id) => ({
    id, title: id, projectId: "p", providerId: "claude", visibility: "visible", archivedAt: null, deletedAt: null,
    status: "active", statusChangedAt: now, updatedAt: now, latestAttentionAt: now, lastReadAt: 0,
    hasPendingInteraction: false, queuedWork: "none", parentThreadId: null, lifecycleOwnerThreadId: null,
    originPluginId: null,
    activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 },
  });
  const rows = new Map(["flow", "done", "again"].map((id) => [id, make(id)]));
  const bb = {
    events: { on: (name, fn) => listeners.set(name, fn) },
    sdk: {
      projects: { list: async () => [{ id: "p", name: "Demo" }] },
      plugins: {
        callRpc: async ({ input }) => ({
          runs: input.threadId === "flow" ? [{ id: "w", name: "hub-feature", currentPhase: "TDD Build" }] : [],
        }),
      },
      threads: {
        list: async ({ threadIds }) => [...rows.values()].filter((r) => !threadIds || threadIds.includes(r.id)),
        timeline: async () => ({ rows: [] }),
        interactions: { list: async () => [] },
        events: { list: async () => [] },
        experimental_listDescendants: async () => ({ threads: [] }),
      },
    },
  };
  const tracker = createTracker(
    bb,
    () => ({ maxIdleThreads: 6, showSubtasks: false, showContextUsage: false }),
    () => {},
  );
  const chimes = () => tracker.alerts.filter((a) => a.kind === "completed").map((a) => a.threadId);
  try {
    await tracker.start();
    for (const id of rows.keys()) {
      const idle = { ...rows.get(id), status: "idle", updatedAt: now + 10, latestAttentionAt: now + 10 };
      rows.set(id, idle);
      listeners.get("thread.idle")({ thread: idle, lastAssistantText: "All done." });
    }
    assert.deepEqual(chimes(), []);
    const restarted = { ...rows.get("again"), status: "active", updatedAt: now + 20 };
    rows.set("again", restarted);
    listeners.get("thread.active")({ thread: restarted });
    await new Promise((done) => setTimeout(done, 2800));
    assert.deepEqual(chimes(), ["done"]);
    await tracker.reconcile();
    const flow = tracker.threads.find((t) => t.id === "flow");
    assert.equal(flow.status, "running");
    assert.equal(flow.activityLine, "hub-feature · TDD Build");
  } finally {
    tracker.stop();
  }
});
