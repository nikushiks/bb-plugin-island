import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifySudo, runSudoUnlock, sudoArgs } from "../lib/sudo-runner.ts";

const FAKE = new URL("./fixtures/fake-sudo.mjs", import.meta.url).pathname;
const ids = { helper: "/usr/local/libexec/zinit-harness-lock", root: "thr_granite", requestId: "harness-lock:thr_granite:1797163200000", hours: 12 };

function setup(t, mode, password) {
  const dir = mkdtempSync(join(tmpdir(), "island-sudo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const report = join(dir, "report.json");
  const expected = createHash("sha256").update(Buffer.concat([Buffer.from(password), Buffer.from("\n")])).digest("hex");
  return { report, command: { file: process.execPath, prefix: [FAKE, report, mode, expected] }, read: () => JSON.parse(readFileSync(report, "utf8")) };
}

test("the password reaches sudo as exactly one stdin line, never argv or env, and every buffer is zeroed", async (t) => {
  const secret = "granite-ridge-pass";
  const { command, read } = setup(t, "ok", secret);
  const password = new TextEncoder().encode(secret);
  const { outcome } = await runSudoUnlock({ ...ids, password }, { command });
  assert.equal(outcome, "approved");
  assert.ok(password.every((b) => b === 0));
  const seen = read();
  assert.equal(seen.match, true);
  assert.equal(seen.lines, 1);
  assert.equal(seen.endsWithNewline, true);
  assert.deepEqual(seen.args, sudoArgs(ids));
  assert.deepEqual(seen.args.slice(0, 5), ["-S", "-k", "-p", "", "--"]);
  assert.equal(seen.env.PATH, "/usr/bin:/bin:/usr/sbin:/sbin");
  assert.ok(Object.keys(seen.env).every((k) => ["PATH", "LANG", "LC_ALL", "__CF_USER_TEXT_ENCODING"].includes(k)), Object.keys(seen.env).join());
  assert.ok(!JSON.stringify(seen).includes(secret));
});

test("sudo's answers map to outcomes, a hung sudo times out even when the kill is refused, and bad bytes never spawn", async (t) => {
  const wrong = setup(t, "wrong", "other");
  assert.equal((await runSudoUnlock({ ...ids, password: new TextEncoder().encode("granite") }, { command: wrong.command })).outcome, "wrong_password");

  const hang = setup(t, "hang", "granite");
  const kills = [];
  const started = Date.now();
  const result = await runSudoUnlock({ ...ids, password: new TextEncoder().encode("granite") }, {
    command: hang.command,
    timeoutMs: 400,
    kill: (pid, signal) => {
      kills.push(signal);
      if (pid < 0) throw Object.assign(new Error("not permitted"), { code: "EPERM" });
      process.kill(pid, signal);
    },
  });
  assert.equal(result.outcome, "timeout");
  assert.deepEqual(kills, ["SIGKILL", "SIGKILL"]);
  assert.ok(Date.now() - started < 5_000);

  for (const bad of ["", "two\nlines", "cr\rhere", "nul\0", "x".repeat(257)]) {
    const password = new TextEncoder().encode(bad), would = setup(t, "ok", bad);
    assert.equal((await runSudoUnlock({ ...ids, password }, { command: would.command })).outcome, "error");
    assert.ok(password.every((b) => b === 0));
    assert.throws(() => would.read(), { code: "ENOENT" });
  }
});

test("grant-action sends strict server-side args, zeros password bytes, and classifies granted stdout", async (t) => {
  const secret = "granite-ridge-action-pass";
  const dbGrant = {
    kind: "action_gate",
    helper: "/usr/local/libexec/zinit-harness-lock",
    root: "thr_granite",
    sourceThreadId: "thr_worker",
    requestId: "action-gate:thr_granite:1797163200000",
    actionClass: "db_write",
    actionKey: "0123456789abcdef0123456789abcdef",
    ttlMin: 15,
    proofSha: "a".repeat(64),
  };
  const chatGrant = {
    kind: "action_gate",
    helper: "/usr/local/libexec/zinit-harness-lock",
    root: "thr_granite",
    sourceThreadId: "thr_worker",
    requestId: "action-gate:thr_granite:1797163201000",
    actionClass: "chat_send",
    actionKey: "b".repeat(32),
    ttlMin: 15,
  };
  assert.deepEqual(sudoArgs(dbGrant), [
    "-S", "-k", "-p", "", "--", dbGrant.helper,
    "grant-action", "thr_worker",
    "--root", "thr_granite",
    "--request", dbGrant.requestId,
    "--class", "db_write",
    "--action-key", dbGrant.actionKey,
    "--ttl-min", "15",
    "--via", "password",
    "--proof-sha", dbGrant.proofSha,
  ]);
  assert.deepEqual(sudoArgs(chatGrant), [
    "-S", "-k", "-p", "", "--", chatGrant.helper,
    "grant-action", "thr_worker",
    "--root", "thr_granite",
    "--request", chatGrant.requestId,
    "--class", "chat_send",
    "--action-key", chatGrant.actionKey,
    "--ttl-min", "15",
    "--via", "password",
  ]);
  assert.equal(
    classifySudo(0, "zinit-harness-lock: granted ag_0123456789abcdef01234567 for thr_worker until 2026-12-13T12:15:00+00:00\n", "", "thr_worker", "action_gate"),
    "approved",
  );
  assert.equal(
    classifySudo(0, "zinit-harness-lock: granted ag_0123456789abcdef01234567 for thr_other until 2026-12-13T12:15:00+00:00\n", "", "thr_worker", "action_gate"),
    "error",
  );
  const { command, read } = setup(t, "ok", secret);
  const password = new TextEncoder().encode(secret);
  const { outcome } = await runSudoUnlock({ ...dbGrant, password }, { command });
  assert.equal(outcome, "approved");
  assert.ok(password.every((b) => b === 0));
  const seen = read();
  assert.equal(seen.match, true);
  assert.deepEqual(seen.args, sudoArgs(dbGrant));
  assert.ok(!JSON.stringify(seen).includes(secret));
});
