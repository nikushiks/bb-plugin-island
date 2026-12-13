import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { authorizing, REQUEST_TTL_MS } from "../lib/harness-lock.ts";
import {
  AWAY_GRACE_MS, BB_PUSH_COALESCE_MS, createRemoteApprove, FREEZE_MS, REMOTE_RENDERER_ID,
  remoteApproveContract, ROOT_CARD_INTERVAL_MS,
} from "../lib/remote-approve.ts";
import { encryptForCard, oaepLabel } from "../lib/remote-crypto.ts";

const client = { experimental_caller: { kind: "client" } };
const PASSWORD = "granite-ridge-pass";
const tick = () => new Promise((done) => setImmediate(done));
const PUSH_CHECK_MS = 7; // The test's stand-in for the 5 s wait before the fallback push check.

// One Mac: a requests file, a clock, a screen, a fake BB (forms, pushes, kv) and a fake sudo.
function world(t, { mode = "away", locked = true, helper = "/usr/local/libexec/zinit-harness-lock", actionHelper = helper } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "island-remote-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = { requestsPath: join(dir, "harness-lock-requests.json"), allowlistPath: join(dir, "allowlist.json") };
  const w = {
    now: Date.now(), mode, locked, lockWorks: true, helper, actionHelper, pmset: 0,
    forms: [], pushes: [], sudo: [], sudoOutcome: "approved", kv: new Map(), threads: new Map(), levels: new Map(),
  };
  w.save = (...rows) => {
    writeFileSync(paths.requestsPath + ".tmp", JSON.stringify({ schema_version: 1, requests: Object.fromEntries(rows.map((r) => [r.threadId, r])) }));
    renameSync(paths.requestsPath + ".tmp", paths.requestsPath);
  };
  w.saveDoc = (requestsRows, actionRows = []) => {
    writeFileSync(paths.requestsPath + ".tmp", JSON.stringify({
      schema_version: 1,
      requests: Object.fromEntries(requestsRows.map((r) => [r.threadId, r])),
      action_requests: Object.fromEntries(actionRows.map((r) => [r.id, r])),
    }));
    renameSync(paths.requestsPath + ".tmp", paths.requestsPath);
  };
  w.pendingDoc = () => JSON.parse(readFileSync(paths.requestsPath, "utf8"));
  w.pending = () => w.pendingDoc().requests;
  w.request = (threadId, ageMs = 0, summary = "Edit: hooks/harness-lock.py", tool = "Edit") => {
    const createdAtMs = w.now - ageMs;
    return { id: `harness-lock:${threadId}:${createdAtMs}`, threadId, sourceThreadId: "thr_worker", tool, summary, createdAtMs };
  };
  w.actionRequest = (threadId, overrides = {}) => {
    const createdAtMs = overrides.createdAtMs ?? w.now;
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
  };
  w.bb = {
    ui: {
      requestInput(req, { signal }) {
        const form = { req, signal, settled: null };
        w.forms.push(form);
        return new Promise((resolve) => {
          form.submit = async (value) => {
            form.description = await req.describeSubmission(value);
            form.settled = "submitted";
            resolve({ outcome: "submitted", value });
          };
          signal.addEventListener("abort", () => {
            form.settled ??= "aborted";
            resolve({ outcome: "cancelled", reason: "aborted" });
          });
        });
      },
    },
    sdk: {
      plugins: {
        async callRpc({ pluginId, method, input }) {
          assert.equal(pluginId, "push-notifications");
          if (method === "notifications.send") {
            w.pushes.push(input);
            return { ok: true, channels: ["mobile"] };
          }
          if (method === "threadNotifications.list") {
            return { threads: Object.fromEntries(input.threadIds.map((id) => [id, w.levels.get(id) ?? { own: "inherit", ancestorCap: null }])) };
          }
          throw Error("unexpected " + method);
        },
      },
      threads: {
        async list({ threadIds }) {
          return threadIds.map((id) => ({ id, title: "Granite Ridge rollout", visibility: "visible", lastReadAt: 0, ...w.threads.get(id) }));
        },
      },
    },
    storage: {
      kv: {
        get: async (k) => (w.kv.has(k) ? structuredClone(w.kv.get(k)) : undefined),
        set: async (k, v) => void w.kv.set(k, structuredClone(v)),
        delete: async (k) => void w.kv.delete(k),
        list: async () => [...w.kv.keys()],
      },
    },
    log: { info() {}, warn() {}, debug() {}, error() {} },
  };
  w.manager = () => {
    const m = createRemoteApprove({
      bb: w.bb, mode: () => w.mode, paths, now: () => w.now, keyBits: 2048, pushCheckDelayMs: PUSH_CHECK_MS,
      sleep: async (ms) => {
        if (ms === PUSH_CHECK_MS) await w.pushGate; // Unset: the push check runs at once.
      },
      resolveHelper: () => w.helper,
      resolveActionHelper: () => w.actionHelper,
      screen: {
        isLocked: async () => w.locked,
        lock: async () => {
          w.pmset++;
          if (w.lockWorks) w.locked = true;
        },
      },
      runSudo: async ({ password, ...ids }) => {
        w.sudo.push({ ...ids, password: new TextDecoder().decode(password) });
        password.fill(0);
        return { outcome: w.sudoOutcome };
      },
    });
    t.after(() => m.stop());
    return m;
  };
  w.submit = async (m, cardId, password = PASSWORD, hours = 12) => {
    const view = await m.rpc["harnessLock.card"]({ cardId }, client);
    assert.ok(view.key, "card has a key");
    const ct = await encryptForCard(view.key.spki, oaepLabel(cardId, view.requestId, view.key.nonce), new TextEncoder().encode(password));
    const input = { cardId, requestId: view.requestId, nonce: view.key.nonce, hours, ct };
    return { input, result: await m.rpc["harnessLock.attempt"](input, client) };
  };
  return w;
}
const cardOf = (form) => form.req.payload.cardId;

test("away rule: a card opens at once on a locked screen, after 2 minutes otherwise, never when off or without the helper", async (t) => {
  const w = world(t, { locked: false });
  const m = w.manager();
  w.save(w.request("thr_granite"));
  await m.sync();
  w.now += AWAY_GRACE_MS - 1000;
  await m.sync();
  assert.equal(w.forms.length, 0);
  w.now += 2000;
  await m.sync();
  assert.equal(w.forms.length, 1);
  const { req } = w.forms[0];
  assert.equal(req.threadId, "thr_granite");
  assert.equal(req.rendererId, REMOTE_RENDERER_ID);
  assert.equal(req.title, "Замок: Edit · hooks/harness-lock.py");
  assert.deepEqual(Object.keys(req.payload).sort(), ["cardId", "requestId", "summary", "threadTitle", "tool", "v"]);
  assert.ok(req.timeoutMs <= REQUEST_TTL_MS);

  const locked = world(t, { locked: true }), lm = locked.manager();
  locked.save(locked.request("thr_ridge"));
  await lm.sync();
  assert.equal(locked.forms.length, 1);

  for (const opts of [{ mode: "off" }, { helper: null }]) {
    const other = world(t, opts), om = other.manager();
    other.save(other.request("thr_ridge", 10 * 60_000));
    await om.sync();
    assert.equal(other.forms.length, 0);
  }
});

test("a card approves exactly its own request, with the password only on sudo's stdin, and is spent afterwards", async (t) => {
  const w = world(t);
  const m = w.manager();
  const req = w.request("thr_granite");
  w.save(req, w.request("thr_ridge"));
  await m.sync();
  const [granite, ridge] = w.forms;
  const { input, result } = await w.submit(m, cardOf(granite), PASSWORD, 2);
  assert.equal(result.outcome, "approved");
  assert.deepEqual(w.sudo, [{ helper: "/usr/local/libexec/zinit-harness-lock", root: "thr_granite", requestId: req.id, hours: 2, password: PASSWORD }]);
  assert.deepEqual(Object.keys(w.pending()), ["thr_ridge"]);
  await granite.submit({ cardId: cardOf(granite), done: true, injected: "anything" });
  assert.deepEqual(granite.description, { title: "Разблокировано на 2 ч" });
  assert.equal((await m.rpc["harnessLock.attempt"](input, client)).outcome, "stale");
  assert.equal(w.sudo.length, 1);

  // A ciphertext made for the previous key or another card's label is refused without sudo.
  const view = await m.rpc["harnessLock.card"]({ cardId: cardOf(ridge) }, client);
  const foreign = await encryptForCard(view.key.spki, oaepLabel(cardOf(granite), view.requestId, view.key.nonce), new TextEncoder().encode(PASSWORD));
  const replay = await m.rpc["harnessLock.attempt"]({ cardId: cardOf(ridge), requestId: view.requestId, nonce: view.key.nonce, hours: 12, ct: foreign }, client);
  assert.equal(replay.outcome, "wrong_password");
  assert.equal(w.sudo.length, 1);

  await m.rpc["harnessLock.deny"]({ cardId: cardOf(ridge), requestId: view.requestId }, client);
  await ridge.submit({ cardId: cardOf(ridge), done: true });
  assert.deepEqual(ridge.description, { title: "Отклонено" });
  assert.deepEqual(w.pending(), {});
});

test("one card per request: a newer request retires the old card, the next opens after the root interval, expiry closes it", async (t) => {
  const w = world(t);
  const m = w.manager();
  const first = w.request("thr_granite");
  w.save(first);
  await m.sync();
  const old = await m.rpc["harnessLock.card"]({ cardId: cardOf(w.forms[0]) }, client);
  w.now += 30_000;
  const second = w.request("thr_granite", 0, "Bash rm -rf ~/.bb/plugins");
  w.save(second);
  await m.sync();
  await tick();
  assert.equal(w.forms[0].settled, "aborted");
  assert.equal(w.forms.length, 1);
  const ct = await encryptForCard(old.key.spki, oaepLabel(cardOf(w.forms[0]), old.requestId, old.key.nonce), new TextEncoder().encode(PASSWORD));
  const stale = await m.rpc["harnessLock.attempt"]({ cardId: cardOf(w.forms[0]), requestId: second.id, nonce: old.key.nonce, hours: 12, ct }, client);
  assert.equal(stale.outcome, "stale");
  w.now += ROOT_CARD_INTERVAL_MS;
  await m.sync();
  await m.sync();
  assert.equal(w.forms.length, 2);
  assert.equal(w.forms[1].req.payload.requestId, second.id);
  assert.equal(w.sudo.length, 0);
  w.now = second.createdAtMs + REQUEST_TTL_MS;
  const view = await m.rpc["harnessLock.card"]({ cardId: cardOf(w.forms[1]) }, client);
  assert.equal(view.status, "expired");
  assert.equal(view.key, null);
});

test("brute force: 3 wrong per request freeze it for 10 minutes across a restart, 6 per hour pause all cards with one warning", async (t) => {
  const w = world(t);
  w.sudoOutcome = "wrong_password";
  let m = w.manager();
  w.save(w.request("thr_granite"));
  await m.sync();
  const card = cardOf(w.forms[0]);
  // Two guesses smuggled into one line count once and never reach sudo.
  assert.equal((await w.submit(m, card, "guess1\nguess2")).result.outcome, "wrong_password");
  assert.equal(w.sudo.length, 0);
  const second = await w.submit(m, card, "guess3");
  assert.equal(second.result.attemptsLeft, 1);
  // The spent nonce and ciphertext replayed on the still-open card cost nothing and reach no sudo.
  const replay = await m.rpc["harnessLock.attempt"](second.input, client);
  assert.deepEqual([replay.outcome, replay.attemptsLeft, w.sudo.length], ["stale", 1, 1]);
  const third = (await w.submit(m, card, "guess4")).result;
  assert.deepEqual([third.outcome, third.attemptsLeft], ["wrong_password", 0]);
  assert.equal(third.frozenUntilMs, w.now + FREEZE_MS);

  m.stop();
  m = w.manager(); // A plugin reload: cards are gone, counters are not.
  await m.sync();
  assert.equal(w.forms.length, 1, "no second card or push for the same request");

  const fresh = world(t);
  fresh.kv = w.kv;
  fresh.now = w.now;
  fresh.sudoOutcome = "wrong_password";
  const fm = fresh.manager();
  fresh.save(fresh.request("thr_ridge"));
  await fm.sync();
  const ridge = cardOf(fresh.forms[0]);
  for (const guess of ["a", "b"]) assert.equal((await fresh.submit(fm, ridge, guess)).result.outcome, "wrong_password");
  const sixth = (await fresh.submit(fm, ridge, "c")).result;
  assert.equal(sixth.outcome, "wrong_password");
  assert.ok(sixth.pausedUntilMs > fresh.now);
  const view = await fm.rpc["harnessLock.card"]({ cardId: ridge }, client);
  assert.equal(view.key, null);
  assert.equal(fresh.pushes.length, 1);
  assert.match(fresh.pushes[0].body, /^6 неверных паролей за час — карточки на паузе до \d\d:\d\d$/);
  assert.equal(fresh.pushes[0].threadId, undefined);
});

test("refusals that cost nothing: plugin callers, a Touch ID prompt in progress, a screen that will not lock", async (t) => {
  const w = world(t, { mode: "always", locked: false });
  const m = w.manager();
  w.save(w.request("thr_granite"));
  await m.sync();
  const cardId = cardOf(w.forms[0]);
  await assert.rejects(m.rpc["harnessLock.card"]({ cardId }, { experimental_caller: { kind: "plugin", pluginId: "context-meter" } }), { code: "forbidden" });

  authorizing.add("thr_granite");
  try {
    assert.equal((await w.submit(m, cardId)).result.outcome, "busy");
  } finally {
    authorizing.delete("thr_granite");
  }

  w.lockWorks = false;
  assert.equal((await w.submit(m, cardId)).result.outcome, "not_locked");
  const again = (await w.submit(m, cardId)).result;
  assert.equal(again.outcome, "not_locked");
  assert.equal(again.attemptsLeft, 3);
  assert.equal(w.pmset, 1, "pmset at most once a minute");
  assert.equal(w.sudo.length, 0);
});

test("the explicit push goes out only when BB's own push would be skipped, and never to a muted thread", async (t) => {
  const cases = [
    [{ visibility: "visible", lastReadAt: 0 }, null, 0],
    [{ visibility: "hidden", lastReadAt: 0 }, null, 1],
    [{ visibility: "visible", lastReadAt: Number.MAX_SAFE_INTEGER }, null, 1],
    [{ visibility: "hidden", lastReadAt: 0 }, { own: "muted", ancestorCap: null }, 0],
    [{ visibility: "hidden", lastReadAt: 0 }, { own: "inherit", ancestorCap: { level: "muted", threadId: "thr_parent" } }, 0],
  ];
  for (const [row, level, expected] of cases) {
    const w = world(t);
    w.threads.set("thr_granite", row);
    if (level) w.levels.set("thr_granite", level);
    const m = w.manager();
    w.save(w.request("thr_granite"));
    await m.sync();
    for (let i = 0; i < 5; i++) await tick();
    assert.equal(w.pushes.length, expected, JSON.stringify([row, level]));
    if (expected) assert.deepEqual(w.pushes[0], { title: "Granite Ridge rollout", body: w.forms[0].req.title, threadId: "thr_granite" });
  }
});

test("a card opened from BB's own push gets no second push; a card BB Desktop shows at once on the Mac still gets one", async (t) => {
  for (const [viewedAfterMs, expected] of [[BB_PUSH_COALESCE_MS + 1500, 0], [0, 1]]) {
    const w = world(t);
    let release;
    w.pushGate = new Promise((done) => (release = done));
    const m = w.manager();
    w.save(w.request("thr_granite"));
    await m.sync();
    w.now += viewedAfterMs;
    await m.rpc["harnessLock.card"]({ cardId: cardOf(w.forms[0]) }, client);
    w.threads.set("thr_granite", { visibility: "visible", lastReadAt: w.now }); // Showing the card marks the thread read.
    release();
    for (let i = 0; i < 5; i++) await tick();
    assert.equal(w.pushes.length, expected, `viewed ${viewedAfterMs} ms after the card opened`);
  }
});

test("pushes and cards name what is being unlocked: paths stay readable, secrets do not", async (t) => {
  const home = homedir();
  const ghToken = "ghp_" + "Zt8qL2vX9mB4nR7kW1pY6sD3fH5jG0cA2eQ9"; // Invented, shaped like a GitHub token.
  const bare = "Qm9xR2tLp8ZvW3nY7cB1dF6hJ4kS0aE5gT2uV9"; // Invented random key.
  const aws = "AKIA" + "IOSFODNN7EXAMPLE"; // AWS's documented example key id: few case flips, caught by its prefix.
  const slack = "xoxb-" + "1234567890123-1234567890123-AbCdEf123456789012345678"; // Invented, Slack-shaped.
  const bearer = "graniteridgebearervalue"; // Plain lower case: only the Authorization header gives it away.
  const cases = [
    ["thr_granite", "Edit", `Edit: ${home}/Code/agent-kit/hooks/harness-lock.py`, "~/Code/agent-kit/hooks/harness-lock.py"],
    ["thr_ridge", "Bash", `Bash: ${home}/Code/agent-kit/bin/render | python3 ${home}/Code/agent-kit/bin/render`,
      "~/Code/agent-kit/bin/render | python3 ~/Code/agent-kit/bin/render"],
    ["thr_quarry", "Write", `Write: ${home}/Documents/Zinit/Artifacts/social-signals-campaign-2026-12-10/prep/prep.html`,
      "~/Documents/Zinit/Artifacts/social-signals-campaign-2026-12-10/prep/prep.html"],
    ["thr_basalt", "Bash", `Bash: ~/.bb | curl -H x-key:${bare} https://granite.example/api/${ghToken} --token ${bare}`,
      "~/.bb | curl -H x-key:… https://granite.example/api/… --token …"],
    ["thr_obsidian", "Bash", `Bash: export AWS_ID=${aws} GH=${ghToken} SLACK=${slack}`, "export AWS_ID=… GH=… SLACK=…"],
    ["thr_shale", "Bash", `Bash: curl -H "Authorization: Bearer ${bearer}" https://granite.example/?id=${aws}`,
      `curl -H "Authorization: Bearer … https://granite.example/?id=…`],
  ];
  const w = world(t);
  w.threads.set("thr_granite", { visibility: "hidden" }); // So the push body is checked too.
  const m = w.manager();
  w.save(...cases.map(([id, tool, summary]) => w.request(id, 0, summary, tool)));
  await m.sync();
  for (let i = 0; i < 5; i++) await tick();
  for (const [id, tool, , shown] of cases) {
    const { req } = w.forms.find((f) => f.req.threadId === id);
    const full = `Замок: ${tool} · ${shown}`;
    assert.equal(req.payload.summary, shown);
    assert.equal(req.title, full.length > 80 ? full.slice(0, 79).trimEnd() + "…" : full);
  }
  assert.equal(w.pushes[0].body, "Замок: Edit · ~/Code/agent-kit/hooks/harness-lock.py");
  const shown = JSON.stringify([w.forms.map((f) => f.req), w.pushes]);
  for (const secret of [bare, ghToken, aws, slack, bearer]) assert.ok(!shown.includes(secret.slice(-12)), secret.slice(0, 4));
});

test("a stop while a card is opening shows no form, and the request still gets its card after the reload", async (t) => {
  const w = world(t);
  let m = w.manager(), release;
  const gate = new Promise((done) => (release = done)), list = w.bb.sdk.threads.list;
  w.bb.sdk.threads.list = async (args) => {
    await gate;
    return list(args);
  };
  w.save(w.request("thr_granite"));
  const syncing = m.sync();
  await tick();
  m.stop();
  release();
  await syncing;
  assert.equal(w.forms.length, 0);
  w.bb.sdk.threads.list = list;
  m = w.manager();
  await m.sync();
  assert.equal(w.forms.length, 1);
  assert.equal(w.forms[0].signal.aborted, false);
});

test("a stop while a card's counters save shows no form, and the reload still cards the request", async (t) => {
  const w = world(t);
  let m = w.manager(), release, saving = false;
  const gate = new Promise((done) => (release = done)), kv = w.bb.storage.kv, set = kv.set;
  kv.set = async (k, v) => {
    const copy = structuredClone(v);
    saving = true;
    await gate;
    await tick(); // A real kv write lands later than the call.
    w.kv.set(k, copy);
  };
  w.save(w.request("thr_granite"));
  const syncing = m.sync();
  for (let i = 0; i < 50 && !saving; i++) await tick();
  assert.ok(saving, "open() reached its counter save");
  m.stop();
  release();
  await syncing; // Returns only after the rollback is written.
  assert.equal(w.forms.length, 0);
  kv.set = set;
  m = w.manager();
  await m.sync();
  assert.equal(w.forms.length, 1);
  assert.equal(w.forms[0].signal.aborted, false);
});

test("action_gate remote cards coexist with harness-lock on the same root, stay dormant on v1 helper, and use server-side grant fields only", async (t) => {
  // Dormant when actionHelper is null (v1 helper installed): harness-lock still opens, action_gate does not.
  const v1 = world(t, { actionHelper: null });
  const vm = v1.manager();
  const h1 = v1.request("thr_granite"), a1 = v1.actionRequest("thr_granite");
  v1.saveDoc([h1], [a1]);
  await vm.sync();
  assert.deepEqual(v1.forms.map((f) => f.req.payload.requestId), [h1.id]);

  // Active when v2 helper is installed: both harness-lock and action_gate open on the same root.
  const w = world(t);
  const m = w.manager();
  const hReq = w.request("thr_granite");
  const dbReq = w.actionRequest("thr_granite");
  const chatReq = w.actionRequest("thr_granite", {
    createdAtMs: w.now - 1000,
    actionClass: "chat_send",
    tool: "sdr_send_new_mail",
    summary: "Send email to Granite Ridge buyer",
    proofSummary: undefined,
    proofSha: undefined,
  });
  w.saveDoc([hReq], [dbReq, chatReq]);
  await m.sync();
  assert.equal(w.forms.length, 3);

  const dbForm = w.forms.find((f) => f.req.payload.requestId === dbReq.id);
  const chatForm = w.forms.find((f) => f.req.payload.requestId === chatReq.id);
  assert.ok(dbForm && chatForm);
  assert.equal(dbForm.req.title, "[DB WRITE] Bash · psql mothership UPDATE gtm.people");

  const view = await m.rpc["harnessLock.card"]({ cardId: cardOf(dbForm) }, client);
  assert.equal(view.kind, "action_gate");
  assert.equal(view.actionClass, "db_write");
  assert.equal(view.display.proofSummary, "dry-run 3 rows; copy rollback exit 0");
  assert.ok(view.key);

  // Client cannot inject sourceThreadId/actionClass/actionKey/proofSha/ttlMin through the RPC schema.
  const ct = await encryptForCard(
    view.key.spki,
    oaepLabel(cardOf(dbForm), view.requestId, view.key.nonce),
    new TextEncoder().encode(PASSWORD),
  );
  assert.equal(
    remoteApproveContract["harnessLock.attempt"].input.safeParse({
      cardId: cardOf(dbForm), requestId: view.requestId, nonce: view.key.nonce, ct,
      actionClass: "paid_run", sourceThreadId: "thr_attacker",
    }).success,
    false,
  );

  // Approve 1-time action grant without hours: sudo gets strict server-side grant-action parameters.
  const res = await m.rpc["harnessLock.attempt"]({
    cardId: cardOf(dbForm), requestId: view.requestId, nonce: view.key.nonce, ct,
  }, client);
  assert.equal(res.outcome, "approved");
  assert.deepEqual(w.sudo, [{
    kind: "action_gate",
    helper: "/usr/local/libexec/zinit-harness-lock",
    root: "thr_granite",
    sourceThreadId: "thr_worker",
    requestId: dbReq.id,
    actionClass: "db_write",
    actionKey: dbReq.actionKey,
    ttlMin: 15,
    proofSha: dbReq.proofSha,
    password: PASSWORD,
  }]);
  await dbForm.submit({ cardId: cardOf(dbForm), done: true });
  assert.deepEqual(dbForm.description, { title: "Одобрено на 1 раз (15 мин)" });

  // Harness-lock request and second action request remain intact on disk.
  assert.deepEqual(w.pendingDoc().requests[hReq.threadId], hReq);
  assert.equal(w.pendingDoc().action_requests[dbReq.id], undefined);
  assert.deepEqual(w.pendingDoc().action_requests[chatReq.id], chatReq);

  // Deny second action request: removes only chatReq, leaves hReq intact.
  await m.rpc["harnessLock.deny"]({ cardId: cardOf(chatForm), requestId: chatReq.id }, client);
  assert.deepEqual(w.pendingDoc().requests[hReq.threadId], hReq);
  assert.deepEqual(w.pendingDoc().action_requests, {});
});
