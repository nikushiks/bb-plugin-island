import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync, closeSync, constants, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import {
  ACTION_GRANT_TTL_MIN,
  adminScript,
  DEFAULT_CLI_PATH,
  dismissHarnessRequest,
  readActiveActionGrants,
  readActiveUnlockedThreads,
  readPendingActionRequests,
  readPendingHarnessRequests,
  REQUEST_TTL_MS,
  respondToActionGate,
  respondToHarnessLock,
  toActionGateInteraction,
  toHarnessLockInteraction,
  unlockHarnessThread,
} from "../lib/harness-lock.ts";
import { registerHttp } from "../lib/http.ts";
import {
  HELPER_SHA256,
  LEGACY_HELPER_SHA256,
  resolveActionGrantHelper,
  resolveUnlockHelper,
} from "../lib/helper.ts";
import { classify, createTracker, orderThreads } from "../lib/tracker.ts";

const decision = (optionId) => ({ action: "decision", optionId });
function request(threadId, createdAtMs = Date.now()) {
  return {
    id: `harness-lock:${threadId}:${createdAtMs}`,
    threadId,
    sourceThreadId: "thr_worker",
    createdAtMs,
    tool: "Edit",
    summary: "Edit guard",
  };
}
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "island-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const requestsPath = join(dir, "harness-lock-requests.json");
  const allowlistPath = join(dir, "allowlist.json");
  const calls = [];
  const deps = {
    requestsPath,
    allowlistPath,
    resolveHelper: () => null,
    runAdmin: async (threadId, cliPath) => { calls.push([threadId, cliPath]); },
  };
  const save = (...rows) => {
    writeFileSync(requestsPath + ".tmp", JSON.stringify({
      schema_version: 1,
      requests: Object.fromEntries(rows.map((r) => [r.threadId, r])),
    }));
    renameSync(requestsPath + ".tmp", requestsPath);
  };
  const read = () => JSON.parse(readFileSync(requestsPath, "utf8"));
  const grant = (expires) => ({
    granted_at: new Date(expires - 3600000).toISOString(),
    expires_at: new Date(expires).toISOString(),
    reason: "BB Island",
  });
  const allow = (allowed_threads) => writeFileSync(allowlistPath, JSON.stringify({ schema_version: 1, allowed_threads }));
  return { dir, deps, save, read, allow, grant, calls };
}

test("only current, valid requests survive, excluding threads with active grants", (t) => {
  const { save, deps, grant, allow } = fixture(t);
  const nowMs = Date.now(), a = request("thr_a", nowMs - REQUEST_TTL_MS);
  assert.equal(REQUEST_TTL_MS, 1800000);
  save(a, request("thr_expired", a.createdAtMs - 1), request("thr_open", nowMs),
    request("thr_future", nowMs + 1), request("bad", nowMs),
    { ...request("thr_wrong", nowMs), id: a.id }, { ...request("thr_b", nowMs), summary: {} });
  allow({ thr_open: grant(nowMs + 60000), thr_a: grant(nowMs), thr_invalid: { expires_at: "bad" } });
  assert.deepEqual(readActiveUnlockedThreads(deps.allowlistPath, nowMs), new Set(["thr_open"]));
  assert.deepEqual(readPendingHarnessRequests({ ...deps, nowMs }), new Map([["thr_a", a]]));
});

test("missing or corrupt files are safe and a missing dismissal creates nothing", (t) => {
  const { dir, deps } = fixture(t);
  dismissHarnessRequest("thr_a", deps.requestsPath);
  assert.deepEqual(readdirSync(dir), []);
  for (const bad of ["{", "null", "[]", '{"requests":42}']) {
    writeFileSync(deps.requestsPath, bad);
    writeFileSync(deps.allowlistPath, bad);
    assert.equal(readPendingHarnessRequests(deps).size, 0);
    assert.equal(readActiveUnlockedThreads(deps.allowlistPath).size, 0);
  }
});

test("invalid IDs and unsafe CLI paths never invoke admin authorization", async (t) => {
  const { deps, calls } = fixture(t);
  for (const bad of ["thr_a; touch /tmp/pwn", "../etc", "", "thr_", "thr_A", "thr_a\n", ["thr_a"]]) {
    await assert.rejects(unlockHarnessThread(bad, deps), /thread/i);
  }
  await assert.rejects(unlockHarnessThread("thr_a", { ...deps, cliPath: "/tmp/evil; id" }), /path/i);
  assert.deepEqual(calls, []);
});

test("a symlink cannot redirect a dismissal to another file", (t) => {
  const { deps, save, dir } = fixture(t);
  save(request("thr_a"));
  const other = join(dir, "other.json");
  renameSync(deps.requestsPath, other);
  symlinkSync(other, deps.requestsPath);
  assert.equal(readPendingHarnessRequests(deps).size, 0);
  assert.throws(() => dismissHarnessRequest("thr_a", deps.requestsPath));
  assert.ok(JSON.parse(readFileSync(other, "utf8")).requests.thr_a);
});

test("dismissal respects the hook's directory lock and retries transient contention", { skip: process.platform !== "darwin" }, async (t) => {
  const { deps, save, read, dir } = fixture(t);
  const a = request("thr_a");
  save(a);
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK | 0x20);
  try {
    assert.throws(() => dismissHarnessRequest(a.threadId, deps.requestsPath), { code: "EAGAIN" });
    assert.deepEqual(read().requests.thr_a, a);
    setTimeout(() => closeSync(fd), 15);
    await respondToHarnessLock(a.threadId, a.id, decision("deny"), deps);
    assert.deepEqual(read().requests, {});
  } catch (error) {
    try { closeSync(fd); } catch {}
    throw error;
  }
});

test("deny removes only the selected thread and preserves the rest of the document", async (t) => {
  const { deps, save, read, calls, dir } = fixture(t);
  const a = request("thr_a"), b = request("thr_b");
  save(a, b);
  await respondToHarnessLock(a.threadId, a.id, decision("deny"), deps);
  assert.deepEqual(read(), { schema_version: 1, requests: { thr_b: b } });
  assert.deepEqual(calls, []);
  assert.deepEqual(readdirSync(dir), ["harness-lock-requests.json"]);
});

test("both allow decisions target the exact thread and dismiss only after success", async (t) => {
  const { deps, save, read, calls } = fixture(t);
  const a = request("thr_a");
  for (const option of ["allow_once", "allow_for_session"]) {
    save(a);
    await respondToHarnessLock(a.threadId, a.id, decision(option), deps);
    assert.deepEqual(read().requests, {});
  }
  assert.deepEqual(calls, [["thr_a", DEFAULT_CLI_PATH], ["thr_a", DEFAULT_CLI_PATH]]);
});

test("cancellation keeps the request, rejects concurrent decisions and permits retry", async (t) => {
  const { deps, save, read } = fixture(t);
  const a = request("thr_a");
  save(a);
  const respond = (option, overrides) =>
    respondToHarnessLock(a.threadId, a.id, decision(option), { ...deps, ...overrides });
  const prompt = Promise.withResolvers();
  const pending = respond("allow_once", { runAdmin: () => prompt.promise });
  await assert.rejects(respond("allow_once"), /progress/);
  await assert.rejects(respond("deny"), /progress/);
  prompt.reject(new Error("User canceled (-128)"));
  await assert.rejects(pending, /cancel/i);
  assert.deepEqual(read().requests.thr_a, a);
  await respond("deny");
  assert.deepEqual(read().requests, {});
});

test("stale, cross-thread, expired and malformed decisions cannot alter a request", async (t) => {
  const { deps, save, calls, read, allow, grant } = fixture(t);
  const a = request("thr_a");
  save(a);
  for (const [id, payload] of [
    ["other:thr_a:1", decision("deny")], [request("thr_ab").id, decision("allow_once")],
    [a.id + "0", decision("deny")], [a.id, { action: "cancel" }], [a.id, decision("yes")],
  ]) await assert.rejects(respondToHarnessLock(a.threadId, id, payload, deps));
  assert.deepEqual(read().requests.thr_a, a);
  allow({ thr_a: grant(Date.now() + 30000) });
  await assert.rejects(respondToHarnessLock(a.threadId, a.id, decision("allow_once"), deps));
  const old = request("thr_old", Date.now() - REQUEST_TTL_MS - 1);
  save(old);
  await assert.rejects(respondToHarnessLock(old.threadId, old.id, decision("allow_once"), deps));
  assert.deepEqual(calls, []);
});

test("HTTP routes lock decisions locally, refreshes and preserves normal SDK routing", async (t) => {
  const { deps, save, calls, read } = fixture(t);
  const a = request("thr_a"), app = new Hono();
  save(a);
  let refreshed = 0, sdkCalls = 0;
  registerHttp({
    sdk: { threads: { interactions: { get() { sdkCalls++; throw Error("stale"); } } } },
    http: { route: (method, path, fn) => app.on(method, path, fn) },
  }, { harnessLock: deps, reconcile: () => refreshed++ });
  const post = (interactionId, payload = decision("allow_once")) => app.request("http://127.0.0.1/actions/respond", {
    method: "POST", headers: { "content-type": "application/json", "x-bb-plugin-token": "test" },
    body: JSON.stringify({ threadId: a.threadId, interactionId, payload }),
  });
  assert.equal((await post(a.id, { action: "cancel" })).status, 400);
  assert.equal((await post(a.id + "\n")).status, 400);
  assert.equal((await post(a.id)).status, 200);
  assert.equal((await post(a.id)).status, 409);
  assert.equal(sdkCalls, 0);
  assert.deepEqual(calls, [["thr_a", DEFAULT_CLI_PATH]]);
  assert.deepEqual(read().requests, {});
  assert.equal(refreshed, 1);
  assert.equal((await post("normal")).status, 409);
  assert.equal(sdkCalls, 1);
});

test("native approval card promotes idle and unread threads above the idle cap", () => {
  const a = request("thr_a"), card = toHarnessLockInteraction(a);
  assert.equal(card.id, a.id);
  assert.equal(card.kind, "approval");
  assert.equal(card.rawKind, "harness_lock");
  assert.equal(card.subjectKind, "harness_lock");
  assert.equal(card.title, "Замок харнесса — открыть на 12 ч?");
  assert.equal(card.toolName, "harness-lock · Edit");
  assert.equal(card.subtitle, a.summary);
  assert.deepEqual(card.options.map((o) => [o.id, o.label]), [["allow_once", "Unlock 12h"], ["deny", "Deny"]]);
  for (const latestAttentionAt of [0, Date.now()]) {
    const status = classify({ status: "idle", latestAttentionAt }, [card]);
    assert.equal(status, "needs_approval");
    const rows = orderThreads([{ id: "running", status: "running", updatedAtMs: 10 },
      { id: a.threadId, status, updatedAtMs: 1 }], 0);
    assert.equal(rows[0].id, a.threadId);
  }
});

test("approval completing after a newer request never erases its replacement", async (t) => {
  const { deps, save, read } = fixture(t);
  const a = request("thr_a", Date.now() - 1000), b = request("thr_a");
  save(a);
  await respondToHarnessLock(a.threadId, a.id, decision("allow_once"), {
    ...deps, runAdmin: async () => save(b),
  });
  assert.deepEqual(read().requests.thr_a, b);
});

test("tracker watches atomic replacement, deduplicates alerts, and restores SDK cards after unlock", async (t) => {
  const { deps, save, allow, grant } = fixture(t);
  const now = Date.now(), listeners = new Map();
  const row = {
    id: "thr_a", title: "Test", projectId: "p", providerId: "claude", visibility: "visible",
    archivedAt: null, deletedAt: null, status: "idle", statusChangedAt: now, updatedAt: now,
    latestAttentionAt: 0, lastReadAt: 0, hasPendingInteraction: false,
    activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0 },
  };
  const a = request(row.id);
  const plan = {
    id: "plan", threadId: row.id, status: "pending", createdAt: now,
    payload: { kind: "approval", availableDecisions: ["deny"], subject: { kind: "plan", plan: "Plan" } },
  };
  const bb = {
    events: { on: (name, fn) => listeners.set(name, fn) },
    sdk: {
      projects: { list: async () => [] },
      threads: {
        list: async () => [row],
        timeline: async () => ({ rows: [] }),
        interactions: { list: async () => [plan] },
        events: { list: async () => [] },
      },
    },
  };
  const tracker = createTracker(bb,
    () => ({ maxIdleThreads: 0, showSubtasks: false, showContextUsage: false }), () => {}, deps);
  t.after(() => tracker.stop());
  await tracker.start();
  assert.deepEqual(tracker.threads, []);
  save(a);
  await t.waitFor(() => assert.equal(tracker.threads.length, 1), { timeout: 3000 });
  assert.equal(tracker.threads[0].status, "needs_approval");
  assert.equal(tracker.threads[0].id, a.threadId);
  assert.deepEqual(tracker.threads[0].interactions, [toHarnessLockInteraction(a)]);
  await tracker.reconcile();
  await tracker.reconcile();
  assert.deepEqual(tracker.alerts.map((x) => [x.kind, x.summary]), [["approval", "Замок харнесса: Edit guard"]]);
  row.hasPendingInteraction = true;
  listeners.get("interaction.pending")({ thread: row, interaction: plan });
  // island's own remote password card for this request is not a second card or a second alert.
  listeners.get("interaction.pending")({ thread: row, interaction: {
    id: "int_remote", threadId: row.id, status: "pending", createdAt: now,
    origin: { kind: "plugin", pluginId: "island", rendererId: "harness-lock-remote" },
    payload: { kind: "plugin", data: { v: 1, cardId: "c".repeat(22) } },
  } });
  assert.deepEqual(tracker.threads[0].interactions.map((c) => c.id), [a.id, plan.id]);
  assert.equal(tracker.threads[0].status, "needs_approval");
  allow({ thr_a: grant(Date.now() + 60000) });
  await tracker.reconcile();
  assert.equal(tracker.threads[0].status, "needs_plan");
  assert.deepEqual(tracker.threads[0].interactions.map((c) => c.id), [plan.id]);
  tracker.stop();
});

const HELPER = "/usr/local/libexec/zinit-harness-lock";
test("Touch ID runs the root helper with validated ids from an empty environment, else today's CLI", async (t) => {
  const { deps, save, read } = fixture(t);
  const a = request("thr_a"), scripts = [];
  const withHelper = { ...deps, resolveHelper: () => HELPER, runAdmin: async (...args) => { scripts.push(args); } };
  save(a);
  await respondToHarnessLock(a.threadId, a.id, decision("allow_once"), withHelper);
  assert.deepEqual(scripts, [["thr_a", HELPER,
    `do shell script "/usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin ${HELPER} unlock thr_a --request ${a.id} --hours 12 --via touch-id" with administrator privileges`]]);
  assert.deepEqual(read().requests, {});
  assert.equal(adminScript("thr_a", DEFAULT_CLI_PATH, false),
    `do shell script "/usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin ${DEFAULT_CLI_PATH} unlock thr_a --hours 12 --reason 'BB Island'" with administrator privileges`);
  await assert.rejects(unlockHarnessThread("thr_a", withHelper), /request/i);
  for (const bad of ["harness-lock:thr_b:1", "harness-lock:thr_a:1;id", "harness-lock:thr_a:" + "1".repeat(17)]) {
    assert.throws(() => adminScript("thr_a", HELPER, true, bad), /request/i);
  }
  assert.equal(scripts.length, 1);
});

test("the root helper is used only when its whole path is root-owned and its hash matches the pin", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "island-helper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const parent = join(dir, "libexec"), path = join(parent, "zinit-harness-lock");
  mkdirSync(parent, { mode: 0o755 });
  chmodSync(dir, 0o755);
  writeFileSync(path, "#!/usr/bin/python3 -I\n", { mode: 0o755 });
  const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
  const me = process.getuid();
  const check = (over = {}) => resolveUnlockHelper({ path, parents: [dir, parent], sha256, ownerUid: me, ...over });
  assert.equal(check(), path);
  const withMode = (target, mode, run) => {
    chmodSync(target, mode);
    try { return run(); } finally { chmodSync(target, 0o755); }
  };
  const cases = [
    ["wrong owner", () => check({ ownerUid: me + 1 })],
    ["wrong hash", () => check({ sha256: HELPER_SHA256 })],
    ["missing", () => check({ path: join(parent, "absent") })],
    ["writable parent", () => withMode(parent, 0o775, check)],
    ["writable file", () => withMode(path, 0o775, check)],
    ["not executable", () => withMode(path, 0o644, check)],
    ["symlink", () => { const link = join(parent, "link"); symlinkSync(path, link); return check({ path: link }); }],
    ["symlinked parent", () => {
      const link = join(dir, "via");
      symlinkSync(parent, link);
      return check({ parents: [dir, link], path: join(link, "zinit-harness-lock") });
    }],
  ];
  for (const [name, run] of cases) assert.equal(run(), null, name);
});

test("the plugin pins agent-kit's helper hash and reads the helper's allowlist output", () => {
  const pinned = readFileSync(new URL("./fixtures/zinit-harness-lock.sha256", import.meta.url), "utf8").split(/\s+/);
  assert.equal(pinned[0], HELPER_SHA256);
  const path = new URL("./fixtures/allowlist-from-helper.json", import.meta.url).pathname;
  const now = Date.parse("2026-12-13T12:00:00+00:00");
  assert.deepEqual(readActiveUnlockedThreads(path, now), new Set(["thr_29ezy5d5ah", "thr_futurekeys", "thr_remote"]));

  const actionPath = new URL("./fixtures/allowlist-action-grant.json", import.meta.url).pathname;
  assert.deepEqual(readActiveUnlockedThreads(actionPath, now), new Set(["thr_29ezy5d5ah", "thr_futurekeys"]));
  assert.deepEqual(readActiveActionGrants(actionPath, now), new Set(["action-gate:thr_granite:1797163140000"]));
});

test("legacy v1 helper keeps working for unlock while action grants stay dormant until v2 is installed", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "island-helper-compat-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const parent = join(dir, "libexec"), path = join(parent, "zinit-harness-lock");
  mkdirSync(parent, { mode: 0o755 });
  chmodSync(dir, 0o755);
  writeFileSync(path, "#!/usr/bin/python3 -I\n", { mode: 0o755 });
  const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
  const me = process.getuid();
  assert.equal(LEGACY_HELPER_SHA256, "7d16545af5ee8a4c91b95326c6f5938aecdc66887235704b896cbe132ab6d1d7");
  assert.notEqual(HELPER_SHA256, LEGACY_HELPER_SHA256);
  // Explicit pin matches unlock and action helper; wrong pin rejects both.
  assert.equal(resolveUnlockHelper({ path, parents: [dir, parent], sha256: digest, ownerUid: me }), path);
  assert.equal(resolveActionGrantHelper({ path, parents: [dir, parent], sha256: digest, ownerUid: me }), path);
  assert.equal(resolveUnlockHelper({ path, parents: [dir, parent], sha256: [LEGACY_HELPER_SHA256, digest], ownerUid: me }), path);
  assert.equal(resolveActionGrantHelper({ path, parents: [dir, parent], sha256: HELPER_SHA256, ownerUid: me }), null);
});

function actionRequest(threadId, overrides = {}) {
  const createdAtMs = overrides.createdAtMs ?? Date.now();
  const base = {
    id: `action-gate:${threadId}:${createdAtMs}`,
    kind: "action_gate",
    threadId,
    sourceThreadId: "thr_worker",
    actionClass: "db_write",
    actionKey: "0123456789abcdef0123456789abcdef",
    tool: "Bash",
    summary: "psql mothership UPDATE gtm.people",
    proofSummary: "dry-run 3 rows; copy rollback exit 0",
    proofSha: "a".repeat(64),
    createdAtMs,
    ...overrides,
  };
  for (const [k, v] of Object.entries(base)) if (v === undefined) delete base[k];
  return base;
}

test("action_gate requests coexist with harness-lock cards, build strict grant-action scripts, and respect helper gating", async (t) => {
  const { deps, read, allow, grant } = fixture(t);
  const nowMs = Date.now();
  const hReq = request("thr_granite", nowMs);
  const dbReq = actionRequest("thr_granite", { createdAtMs: nowMs - 1000 });
  const chatReq = actionRequest("thr_granite", {
    createdAtMs: nowMs,
    actionClass: "chat_send",
    tool: "sdr_send_new_mail",
    summary: "Send email to Granite Ridge buyer",
    proofSummary: undefined,
    proofSha: undefined,
  });
  const missingProof = actionRequest("thr_granite", { createdAtMs: nowMs - 2000, proofSha: undefined });
  const grantedReq = actionRequest("thr_granite", { createdAtMs: nowMs - 3000, actionClass: "paid_run", proofSha: undefined });

  const writeDoc = (doc) => {
    writeFileSync(deps.requestsPath + ".tmp", JSON.stringify(doc));
    renameSync(deps.requestsPath + ".tmp", deps.requestsPath);
  };
  writeDoc({
    schema_version: 1,
    requests: { [hReq.threadId]: hReq },
    action_requests: {
      [dbReq.id]: dbReq,
      [chatReq.id]: chatReq,
      [missingProof.id]: missingProof,
      [grantedReq.id]: grantedReq,
    },
  });
  // Active 12h harness unlock NEVER suppresses action_requests; only matching action_grants does.
  writeFileSync(deps.allowlistPath, JSON.stringify({
    schema_version: 1,
    allowed_threads: { thr_granite: grant(nowMs + 60_000) },
    manual_terminal_until: null,
    action_grants: {
      ["ag_" + "9".repeat(24)]: {
        thread: grantedReq.sourceThreadId,
        root: grantedReq.threadId,
        action_class: "paid_run",
        action_key: grantedReq.actionKey,
        granted_at: new Date(nowMs - 1000).toISOString(),
        expires_at: new Date(nowMs + 60_000).toISOString(),
        uses_max: 1,
        request_id: grantedReq.id,
        via: "touch-id",
      },
    },
  }));

  const pending = readPendingActionRequests({ ...deps, nowMs });
  assert.deepEqual([...pending.keys()].sort(), [dbReq.id, chatReq.id].sort());

  // 1-time card rendering: class badge, proof summary, no 2h/12h selector.
  const card = toActionGateInteraction(dbReq);
  assert.equal(card.id, dbReq.id);
  assert.equal(card.rawKind, "action_gate");
  assert.equal(card.subjectKind, "action_gate");
  assert.equal(card.kind, "approval");
  assert.equal(card.toolName, "[DB WRITE] · Bash");
  assert.ok(card.subtitle.includes(dbReq.summary));
  assert.ok(card.subtitle.includes(dbReq.proofSummary));
  assert.deepEqual(card.options.map((o) => [o.id, o.label]), [["allow_once", "Approve once (15 min)"], ["deny", "Deny"]]);

  // adminScript uses server-side action fields only.
  assert.equal(
    adminScript(dbReq, HELPER),
    `do shell script "/usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin ${HELPER} grant-action ${dbReq.sourceThreadId} --root ${dbReq.threadId} --request ${dbReq.id} --class db_write --action-key ${dbReq.actionKey} --ttl-min ${ACTION_GRANT_TTL_MIN} --via touch-id --proof-sha ${dbReq.proofSha}" with administrator privileges`,
  );
  assert.equal(
    adminScript(chatReq, HELPER),
    `do shell script "/usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin ${HELPER} grant-action ${chatReq.sourceThreadId} --root ${chatReq.threadId} --request ${chatReq.id} --class chat_send --action-key ${chatReq.actionKey} --ttl-min ${ACTION_GRANT_TTL_MIN} --via touch-id" with administrator privileges`,
  );
  assert.throws(() => adminScript(missingProof, HELPER), /proof/i);

  // Refuses allow_for_session and refuses when v2 helper is not installed.
  await assert.rejects(
    respondToActionGate(dbReq.threadId, dbReq.id, decision("allow_for_session"), { ...deps, resolveActionHelper: () => HELPER }),
  );
  await assert.rejects(
    respondToActionGate(dbReq.threadId, dbReq.id, decision("allow_once"), { ...deps, resolveActionHelper: () => null }),
    /helper|reinstall/i,
  );

  // HTTP route dispatches action-gate locally; approve dismisses only that action request and preserves requests[root].
  const scripts = [];
  const actionDeps = {
    ...deps,
    resolveActionHelper: () => HELPER,
    runAdmin: async (...args) => { scripts.push(args); },
  };
  const app = new Hono();
  let refreshed = 0;
  registerHttp({
    sdk: { threads: { interactions: { get() { throw Error("should not reach sdk"); } } } },
    http: { route: (method, path, fn) => app.on(method, path, fn) },
  }, { harnessLock: actionDeps, reconcile: () => refreshed++ });
  const post = (interactionId, payload) => app.request("http://127.0.0.1/actions/respond", {
    method: "POST", headers: { "content-type": "application/json", "x-bb-plugin-token": "test" },
    body: JSON.stringify({ threadId: dbReq.threadId, interactionId, payload }),
  });

  assert.equal((await post(dbReq.id, decision("allow_once"))).status, 200);
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0][1], HELPER);
  assert.ok(scripts[0][2].includes(`grant-action ${dbReq.sourceThreadId} --root ${dbReq.threadId} --request ${dbReq.id} --class db_write`));
  assert.equal(refreshed, 1);
  // Harness-lock request and other action_request are still intact.
  const afterApprove = read();
  assert.deepEqual(afterApprove.requests[hReq.threadId], hReq);
  assert.equal(afterApprove.action_requests[dbReq.id], undefined);
  assert.deepEqual(afterApprove.action_requests[chatReq.id], chatReq);

  // Deny removes only chatReq and still preserves hReq.
  assert.equal((await post(chatReq.id, decision("deny"))).status, 200);
  const afterDeny = read();
  assert.deepEqual(afterDeny.requests[hReq.threadId], hReq);
  assert.equal(afterDeny.action_requests[chatReq.id], undefined);

  // Cap at 20 pending action_requests, keeping the 20 newest.
  allow({});
  const many = {};
  for (let i = 0; i < 25; i++) {
    const r = actionRequest("thr_granite", {
      createdAtMs: nowMs - (25 - i) * 1000,
      actionClass: "paid_run",
      proofSummary: undefined,
      proofSha: undefined,
    });
    many[r.id] = r;
  }
  writeDoc({ schema_version: 1, requests: {}, action_requests: many });
  const capped = readPendingActionRequests({ ...deps, nowMs });
  assert.equal(capped.size, 20);
  assert.equal([...capped.values()][0].createdAtMs, nowMs - 20 * 1000);
  assert.equal([...capped.values()].at(-1).createdAtMs, nowMs - 1000);
});

test("tracker keeps action_gate cards dormant until v2 helper is installed and shows both cards on the same root once active", async (t) => {
  const { deps } = fixture(t);
  const now = Date.now(), listeners = new Map();
  const row = {
    id: "thr_granite", title: "Granite Ridge", projectId: "p", providerId: "claude", visibility: "visible",
    archivedAt: null, deletedAt: null, status: "idle", statusChangedAt: now, updatedAt: now,
    latestAttentionAt: 0, lastReadAt: 0, hasPendingInteraction: false,
    activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0 },
  };
  const hReq = request(row.id, now);
  const aReq = actionRequest(row.id, { createdAtMs: now });
  writeFileSync(deps.requestsPath + ".tmp", JSON.stringify({
    schema_version: 1,
    requests: { [row.id]: hReq },
    action_requests: { [aReq.id]: aReq },
  }));
  renameSync(deps.requestsPath + ".tmp", deps.requestsPath);
  const bb = {
    events: { on: (name, fn) => listeners.set(name, fn) },
    sdk: {
      projects: { list: async () => [] },
      threads: {
        list: async () => [row],
        timeline: async () => ({ rows: [] }),
        interactions: { list: async () => [] },
        events: { list: async () => [] },
      },
    },
  };
  let actionHelper = null;
  const tracker = createTracker(
    bb,
    () => ({ maxIdleThreads: 0, showSubtasks: false, showContextUsage: false }),
    () => {},
    { ...deps, resolveActionHelper: () => actionHelper },
  );
  t.after(() => tracker.stop());
  await tracker.start();
  // Dormant when actionHelper is null (v1 helper installed): only harness-lock card surfaces.
  assert.deepEqual(tracker.threads[0].interactions.map((c) => c.id), [hReq.id]);

  // Once v2 helper is installed, both cards coexist on the same root without overwriting each other.
  actionHelper = HELPER;
  await tracker.reconcile();
  assert.deepEqual(tracker.threads[0].interactions.map((c) => c.id), [hReq.id, aReq.id]);
  assert.equal(tracker.threads[0].status, "needs_approval");
});
