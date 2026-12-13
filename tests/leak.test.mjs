// Leak test: a random sentinel password goes the whole remote path (card RPC → browser encrypt →
// harnessLock.attempt → decrypt → sudo runner → fake sudo on stdin), once accepted and once
// rejected. Then every place it could have landed is searched for it in every common encoding.
// The sentinel is never printed, never put in argv or env, and never written by this test.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createRemoteApprove } from "../lib/remote-approve.ts";
import { encryptForCard, oaepLabel } from "../lib/remote-crypto.ts";
import { runSudoUnlock } from "../lib/sudo-runner.ts";

const FAKE = new URL("./fixtures/fake-sudo.mjs", import.meta.url).pathname;
const client = { experimental_caller: { kind: "client" } };

function encodings(secret) {
  const raw = Buffer.from(secret, "utf8");
  const b64 = raw.toString("base64");
  return {
    raw, base64: Buffer.from(b64), base64NoPad: Buffer.from(b64.replace(/=+$/, "")),
    base64url: Buffer.from(raw.toString("base64url")), hex: Buffer.from(raw.toString("hex")),
    HEX: Buffer.from(raw.toString("hex").toUpperCase()), utf16le: Buffer.from(secret, "utf16le"),
    url: Buffer.from(encodeURIComponent(secret)), lower: Buffer.from(secret.toLowerCase()),
  };
}
function files(dir, since = 0, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files(path, since, out);
    else if (entry.isFile()) {
      const info = statSync(path);
      if (info.mtimeMs >= since && info.size < 200 * 1024 * 1024) out.push(path);
    }
  }
  return out;
}

test("the password appears in no log, file, RPC body, argv, env, push or buffer", async (t) => {
  const started = Date.now() - 1000;
  const data = mkdtempSync(join(tmpdir(), "island-leak-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const accepted = "ZINIT-LEAK-SENTINEL-" + randomBytes(8).toString("hex");
  const rejected = "ZINIT-LEAK-SENTINEL-" + randomBytes(8).toString("hex");
  const expected = createHash("sha256").update(accepted + "\n").digest("hex");
  const record = (name, value) => appendFileSync(join(data, name), JSON.stringify(value) + "\n");
  const requestsPath = join(data, "harness-lock-requests.json");
  const forms = [], buffers = [];
  const kv = new Map();
  const bb = {
    ui: {
      requestInput(req, { signal }) {
        record("interactions.jsonl", { title: req.title, payload: req.payload, presentation: req.presentation });
        return new Promise((resolve) => {
          forms.push({ req, submit: async (value) => {
            record("interactions.jsonl", { resolution: await req.describeSubmission(value) });
            resolve({ outcome: "submitted", value });
          } });
          signal.addEventListener("abort", () => resolve({ outcome: "cancelled", reason: "aborted" }));
        });
      },
    },
    sdk: {
      plugins: { callRpc: async ({ input }) => (record("pushes.jsonl", input), { ok: true, channels: [], threads: {} }) },
      threads: { list: async ({ threadIds }) => threadIds.map((id) => ({ id, title: "Granite Ridge", visibility: "visible", lastReadAt: 0 })) },
    },
    storage: {
      kv: {
        get: async (k) => kv.get(k),
        set: async (k, v) => {
          kv.set(k, structuredClone(v));
          writeFileSync(join(data, "kv.json"), JSON.stringify(Object.fromEntries(kv)));
        },
        delete: async (k) => void kv.delete(k),
        list: async () => [...kv.keys()],
      },
    },
    log: Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level, (m) => record("plugin.log", { level, m })])),
  };
  const m = createRemoteApprove({
    bb, mode: () => "always", paths: { requestsPath, allowlistPath: join(data, "allowlist.json") },
    pushCheckDelayMs: 0,
    resolveHelper: () => "/usr/local/libexec/zinit-harness-lock",
    resolveActionHelper: () => "/usr/local/libexec/zinit-harness-lock",
    screen: { isLocked: async () => true, lock: async () => {} },
    runSudo: (request) => {
      buffers.push(request.password);
      return runSudoUnlock(request, { command: { file: process.execPath, prefix: [FAKE, join(data, `sudo-${buffers.length}.json`), "ok", expected] } });
    },
  });
  t.after(() => m.stop());
  const rpc = async (method, input) => {
    record("rpc-bodies.jsonl", { method, input });
    const output = await m.rpc[method](input, client);
    record("rpc-bodies.jsonl", { method, output });
    return output;
  };
  const now = Date.now();
  const req = (threadId) => ({ id: `harness-lock:${threadId}:${now}`, threadId, sourceThreadId: "thr_worker", tool: "Edit", summary: "Edit hooks", createdAtMs: now });
  const actionReq = (threadId, ageMs) => ({
    id: `action-gate:${threadId}:${now - ageMs}`,
    kind: "action_gate",
    threadId,
    sourceThreadId: "thr_worker",
    actionClass: "db_write",
    actionKey: "0123456789abcdef0123456789abcdef",
    tool: "Bash",
    summary: "psql mothership UPDATE gtm.people",
    proofSummary: "dry-run 2 rows; rollback exit 0",
    proofSha: "a".repeat(64),
    createdAtMs: now - ageMs,
  });
  const a1 = actionReq("thr_granite", 100), a2 = actionReq("thr_ridge", 200);
  writeFileSync(requestsPath + ".tmp", JSON.stringify({
    schema_version: 1,
    requests: { thr_granite: req("thr_granite"), thr_ridge: req("thr_ridge") },
    action_requests: { [a1.id]: a1, [a2.id]: a2 },
  }));
  renameSync(requestsPath + ".tmp", requestsPath);
  await m.sync();
  assert.equal(forms.length, 4);

  const outcomes = [];
  for (const [form, secret, isAction] of [
    [forms[0], accepted, false],
    [forms[1], rejected, false],
    [forms[2], accepted, true],
    [forms[3], rejected, true],
  ]) {
    const cardId = form.req.payload.cardId;
    const view = await rpc("harnessLock.card", { cardId });
    const bytes = new TextEncoder().encode(secret);
    const ct = await encryptForCard(view.key.spki, oaepLabel(cardId, view.requestId, view.key.nonce), bytes);
    bytes.fill(0);
    const attemptInput = isAction
      ? { cardId, requestId: view.requestId, nonce: view.key.nonce, ct }
      : { cardId, requestId: view.requestId, nonce: view.key.nonce, hours: 12, ct };
    outcomes.push((await rpc("harnessLock.attempt", attemptInput)).outcome);
    await form.submit({ cardId, done: true });
  }
  assert.deepEqual(outcomes, ["approved", "wrong_password", "approved", "wrong_password"]);
  assert.equal(buffers.length, 4);
  assert.ok(buffers.every((b) => b.every((x) => x === 0)), "password buffers are zeroed");
  const reports = [1, 2, 3, 4].map((n) => JSON.parse(readFileSync(join(data, `sudo-${n}.json`), "utf8")));
  assert.deepEqual(
    reports.map((r) => [r.match, r.lines]),
    [[true, 1], [false, 1], [true, 1], [false, 1]],
    "each secret reached sudo's stdin as one line",
  );
  assert.ok(reports[2].args.includes("grant-action"), "third call ran grant-action");
  assert.ok(reports.every((r) => r.ps.length > 0), "argv and env were captured from ps -E");

  const places = [
    ...files(data),
    ...files(join(homedir(), ".bb/logs"), started),
    ...files(join(homedir(), ".bb/plugins/island/logs"), started),
  ];
  const names = new Set(places.map((p) => p.slice(data.length + 1)));
  for (const name of ["kv.json", "plugin.log", "rpc-bodies.jsonl", "interactions.jsonl", "sudo-1.json", "sudo-2.json", "sudo-3.json", "sudo-4.json"]) {
    assert.ok(names.has(name), "searched " + name);
  }
  const scan = (label, secret, paths) => {
    const hits = [], needles = encodings(secret);
    for (const path of paths) {
      const content = readFileSync(path);
      for (const [name, needle] of Object.entries(needles)) if (content.includes(needle)) hits.push(`${label}:${name}:${path}`);
    }
    for (const [name, needle] of Object.entries(needles)) {
      const s = needle.toString("latin1");
      if (process.argv.some((a) => a.includes(s)) || Object.values(process.env).some((v) => v?.includes(s))) hits.push(`${label}:${name}:process`);
    }
    return hits;
  };
  // Positive control: a planted base64 copy of a third sentinel must be found.
  const control = "ZINIT-LEAK-SENTINEL-" + randomBytes(8).toString("hex");
  writeFileSync(join(data, "control.txt"), Buffer.from(control).toString("base64"));
  assert.ok(scan("control", control, [join(data, "control.txt")]).some((h) => h.startsWith("control:base64:")));
  const hits = [...scan("accepted", accepted, places), ...scan("rejected", rejected, places)];
  assert.deepEqual(hits, []);
});
