// Stands in for /usr/bin/sudo in tests: reads stdin to EOF, checks it against an expected sha256
// (so the password itself never has to be written anywhere), snapshots its own argv and
// environment through `ps -E`, and answers the way sudo plus the root helper would.
// argv: <report.json> <ok|wrong|hang> <sha256 of expected stdin> <sudo arguments...>
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const [report, mode, expected, ...args] = process.argv.slice(2);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const stdin = Buffer.concat(chunks);
const match = createHash("sha256").update(stdin).digest("hex") === expected;
const ps = execFileSync("/bin/ps", ["-E", "-ww", "-o", "args=", "-p", String(process.pid)], { encoding: "latin1" });
const lines = stdin.filter((b) => b === 0x0a).length;
const endsWithNewline = stdin.at(-1) === 0x0a;
for (const c of chunks) c.fill(0);
stdin.fill(0);
const action = args[6];
const target = args[7];
const out = mode === "ok" && match
  ? action === "grant-action"
    ? `zinit-harness-lock: granted ag_0123456789abcdef01234567 for ${target} until 2026-12-13T12:15:00+00:00\n`
    : `zinit-harness-lock: unlocked ${target} until 2026-12-14T00:00:00+00:00\n`
  : "";
const err = out ? "" : "Sorry, try again.\nsudo: no password was provided\nsudo: 1 incorrect password attempt\n";
writeFileSync(report, JSON.stringify({ args, env: process.env, ps, match, lines, endsWithNewline, out, err }));
if (mode === "hang") setInterval(() => {}, 1000);
else {
  process.stdout.write(out);
  process.stderr.write(err);
  process.exitCode = out ? 0 : 1;
}
