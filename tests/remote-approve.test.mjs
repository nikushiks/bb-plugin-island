import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorizing, REQUEST_TTL_MS } from "../lib/harness-lock.ts";
import { AWAY_GRACE_MS, createRemoteApprove, FREEZE_MS, REMOTE_RENDERER_ID, ROOT_CARD_INTERVAL_MS } from "../lib/remote-approve.ts";
import { encryptForCard, oaepLabel } from "../lib/remote-crypto.ts";

const client = { experimental_caller: { kind: "client" } };
const PASSWORD = "granite-ridge-pass";
const tick = () => new Promise((done) => setImmediate(done));

// One Mac: a requests file, a clock, a screen, a fake BB (forms, pushes, kv) and a fake sudo.
function world(t, { mode = "away", locked = true, helper = "/usr/local/libexec/zinit-harness-lock" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "island-remote-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = { requestsPath: join(dir, "harness-lock-requests.json"), allowlistPath: join(dir, "allowlist.json") };
  const w = {
    now: Date.now(), mode, locked, lockWorks: true, helper, pmset: 0,
    forms: [], pushes: [], sudo: [], sudoOutcome: "approved", kv: new Map(), threads: new Map(), levels: new Map(),
  };
  w.save = (...rows) => {
    writeFileSync(paths.requestsPath + ".tmp", JSON.stringify({ schema_version: 1, requests: Object.fromEntries(rows.map((r) => [r.threadId, r])) }));
    renameSync(paths.requestsPath + ".tmp", paths.requestsPath);
  };
  w.pending = () => JSON.parse(readFileSync(paths.requestsPath, "utf8")).requests;
  w.request = (threadId, ageMs = 0, summary = "Edit hooks/harness-lock.py") => {
    const createdAtMs = w.now - ageMs;
    return { id: `harness-lock:${threadId}:${createdAtMs}`, threadId, sourceThreadId: "thr_worker", tool: "Edit", summary, createdAtMs };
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
      bb: w.bb, mode: () => w.mode, paths, now: () => w.now, keyBits: 2048, pushCheckDelayMs: 0,
      sleep: async () => {},
      resolveHelper: () => w.helper,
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
  assert.equal(req.title, "Замок: Edit · Edit hooks/harness-lock.py");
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
  assert.equal((await w.submit(m, card, "guess3")).result.attemptsLeft, 1);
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
