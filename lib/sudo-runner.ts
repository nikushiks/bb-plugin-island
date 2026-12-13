import { type ChildProcess, spawn } from "node:child_process";
import type { ActionClass } from "./harness-lock.ts";
import { SYSTEM_PATH } from "./helper.ts";
import { passwordBytesValid } from "./remote-crypto.ts";

export const SUDO = "/usr/bin/sudo";
export const SUDO_TIMEOUT_MS = 60_000;
const OUTPUT_CAP = 4096;
const GRANTED_LINE = /^zinit-harness-lock: granted ag_[0-9a-f]{24} for (thr_[a-z0-9]+) until /m;

export type SudoOutcome = "approved" | "wrong_password" | "timeout" | "error";
export interface SudoUnlockRequest {
  kind?: "harness_lock";
  helper: string;
  root: string;
  requestId: string;
  hours: 2 | 12;
  /** Zeroed by the runner before it returns, whatever happens. */
  password: Uint8Array;
}
export interface SudoActionGrantRequest {
  kind: "action_gate";
  helper: string;
  root: string;
  sourceThreadId: string;
  requestId: string;
  actionClass: ActionClass;
  actionKey: string;
  ttlMin: number;
  proofSha?: string;
  /** Zeroed by the runner before it returns, whatever happens. */
  password: Uint8Array;
}
export type SudoRequest = SudoUnlockRequest | SudoActionGrantRequest;
export type SudoIds = Omit<SudoUnlockRequest, "password"> | Omit<SudoActionGrantRequest, "password">;
export interface SudoDeps {
  /** Test seam only: a fake sudo and arguments placed before sudo's own. Production runs /usr/bin/sudo. */
  command?: { file: string; prefix: string[] };
  timeoutMs?: number;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
}

/**
 * `-S` reads the password from stdin, `-k` neither uses nor refreshes a cached sudo ticket (no
 * agent can reuse this approval), `-p ""` prints no prompt. Only validated ids/digests are in argv.
 */
export function sudoArgs(ids: SudoIds) {
  if (ids.kind === "action_gate") {
    if (ids.actionClass === "db_write" && !ids.proofSha) {
      throw Error("Action Gate db_write requires a proof SHA-256.");
    }
    const args = [
      "-S", "-k", "-p", "", "--", ids.helper,
      "grant-action", ids.sourceThreadId,
      "--root", ids.root,
      "--request", ids.requestId,
      "--class", ids.actionClass,
      "--action-key", ids.actionKey,
      "--ttl-min", String(ids.ttlMin),
      "--via", "password",
    ];
    if (ids.proofSha) args.push("--proof-sha", ids.proofSha);
    return args;
  }
  return ["-S", "-k", "-p", "", "--", ids.helper, "unlock", ids.root, "--request", ids.requestId, "--hours", String(ids.hours), "--via", "password"];
}

export function classifySudo(
  code: number | null,
  stdout: string,
  stderr: string,
  target: string,
  kind: "harness_lock" | "action_gate" = "harness_lock",
): SudoOutcome {
  if (code === 0) {
    if (kind === "action_gate") {
      const match = GRANTED_LINE.exec(stdout);
      if (match && match[1] === target) return "approved";
    } else if (stdout.includes(`zinit-harness-lock: unlocked ${target} until `)) {
      return "approved";
    }
  }
  if (code !== 0 && /incorrect password attempt/.test(stderr)) return "wrong_password";
  return "error";
}

function capture(stream: NodeJS.ReadableStream | null, into: Buffer[]) {
  let size = 0;
  stream?.on("data", (chunk: Buffer) => {
    if (size >= OUTPUT_CAP) return;
    into.push(chunk.subarray(0, OUTPUT_CAP - size));
    size += chunk.length;
  });
  stream?.on("error", () => {});
}

/**
 * Runs the root helper through sudo with the password on stdin only: one line, then EOF, so one
 * call is exactly one try. The child gets a minimal C-locale environment. A 60 s timer kills the
 * process group; a refused kill (sudo is setuid root) is ignored and the call still ends as timeout.
 */
export function runSudoUnlock(request: SudoRequest, deps: SudoDeps = {}): Promise<{ outcome: SudoOutcome }> {
  const { password, ...ids } = request;
  if (!passwordBytesValid(password)) {
    password.fill(0);
    return Promise.resolve({ outcome: "error" });
  }
  const line = Buffer.allocUnsafeSlow(password.byteLength + 1);
  line.set(password);
  line[password.byteLength] = 0x0a;
  password.fill(0);
  const { file, prefix } = deps.command ?? { file: SUDO, prefix: [] };
  const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
  return new Promise((resolve) => {
    let child: ChildProcess | undefined, timer: NodeJS.Timeout | undefined, settled = false;
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    const finish = (outcome: SudoOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      line.fill(0);
      for (const stream of [child?.stdin, child?.stdout, child?.stderr]) {
        try {
          stream?.destroy();
        } catch {
          // Already closed.
        }
      }
      resolve({ outcome });
    };
    try {
      child = spawn(file, [...prefix, ...sudoArgs(ids)], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { PATH: SYSTEM_PATH, LANG: "C", LC_ALL: "C" },
        detached: true,
      });
    } catch {
      finish("error");
      return;
    }
    child.on("error", () => finish("error"));
    capture(child.stdout, stdout);
    capture(child.stderr, stderr);
    child.on("close", (code) => {
      const kind = ids.kind === "action_gate" ? "action_gate" : "harness_lock";
      const target = ids.kind === "action_gate" ? ids.sourceThreadId : ids.root;
      finish(classifySudo(code, Buffer.concat(stdout).toString("latin1"), Buffer.concat(stderr).toString("latin1"), target, kind));
    });
    timer = setTimeout(() => {
      const pid = child?.pid;
      if (pid) {
        for (const target of [-pid, pid]) {
          try {
            kill(target, "SIGKILL");
          } catch {
            // EPERM on a setuid-root sudo or ESRCH after exit: the call ends as timeout either way.
          }
        }
      }
      finish("timeout");
    }, deps.timeoutMs ?? SUDO_TIMEOUT_MS);
    if (!child.stdin) {
      finish("error");
      return;
    }
    child.stdin.on("error", () => {});
    child.stdin.end(line, () => line.fill(0));
  });
}
