import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { defineSettings, settingsSchema } from "./lib/settings.ts";
import { createTracker } from "./lib/tracker.ts";
import { registerHttp } from "./lib/http.ts";
import { NativeService } from "./lib/native-service.ts";
import { Revisions } from "./lib/revisions.ts";
import type { IslandSnapshot } from "./lib/contract.ts";
import { createRemoteApprove, remoteApproveContract } from "./lib/remote-approve.ts";

export default async function island(bb: BbPluginApi) {
  const handle = defineSettings(bb);
  let settings = settingsSchema.parse(await handle.get());
  const current = () => settings;
  const revisions = new Revisions();
  const changed = () => revisions.bump();
  const tracker = createTracker(bb, current, changed);
  const native = new NativeService(bb);
  // Remote Harness Lock approval: a password card in BB web when Nika is away from the Mac.
  const remote = createRemoteApprove({ bb, mode: () => settings.remoteApproval });
  bb.rpc.register(remoteApproveContract, remote.rpc);
  let lastClientSeenAtMs: number | null = null;
  let lastClientRevision: number | null = null;
  let lastClientTransport: string | null = null;
  const snapshot = (): IslandSnapshot => ({
    revision: revisions.revision,
    threads: tracker.threads,
    alerts: tracker.alerts,
    settings,
  });
  const reconcile = () => {
    void tracker.reconcile().catch(() => {});
  };
  handle.onChange((next, prev) => {
    const valid = settingsSchema.safeParse(next);
    if (!valid.success) return;
    settings = valid.data;
    changed();
    if (next.remoteApproval !== prev.remoteApproval) void remote.sync();
    if (next.nativeEnabled !== prev.nativeEnabled) {
      void native.control(next.nativeEnabled ? "start" : "stop").catch(() => {});
    }
    if (
      next.maxIdleThreads !== prev.maxIdleThreads || next.showSubtasks !== prev.showSubtasks ||
      next.showContextUsage !== prev.showContextUsage
    ) reconcile();
  });
  registerHttp(bb, {
    snapshot,
    seen: (transport, applied) => {
      lastClientSeenAtMs = Date.now();
      lastClientTransport = transport;
      if (applied !== null) lastClientRevision = applied;
    },
    revision: revisions,
    save: (change) => handle.experimental_set(change),
    reconcile,
  });
  bb.background.service("island", {
    async start(signal) {
      if (signal.aborted) return;
      revisions.open();
      const close = () => {
        tracker.stop();
        revisions.close();
      };
      signal.addEventListener("abort", close, { once: true });
      try {
        const started = tracker.start();
        await Promise.all([started, native.activate(signal, settings.nativeEnabled)]);
      } finally {
        close();
        signal.removeEventListener("abort", close);
      }
    },
  });
  bb.background.service("remote-approve", {
    async start(signal) {
      if (signal.aborted) return;
      // Stop at once on abort, even while start() still awaits its first sync, so open() sees it.
      let wake = () => {};
      const stop = () => {
        remote.stop();
        wake();
      };
      signal.addEventListener("abort", stop, { once: true });
      try {
        await remote.start();
        if (!signal.aborted) await new Promise<void>((done) => (wake = done));
      } finally {
        signal.removeEventListener("abort", stop);
        remote.stop();
      }
    },
  });
  bb.onDispose(() => {
    remote.stop();
    revisions.close();
    tracker.stop();
  });
  const counts = () => {
    const out: Record<string, number> = {
      needs_plan: 0,
      needs_approval: 0,
      needs_answer: 0,
      failed: 0,
      running: 0,
      done_unread: 0,
      idle: 0,
    };
    for (const t of tracker.threads) out[t.status]++;
    return out;
  };
  const status = () => ({
    pid: native.pid,
    running: native.pid !== null,
    fingerprint: native.fingerprint,
    revision: revisions.revision,
    lastClientSeenAtMs,
    lastClientRevision,
    lastClientTransport,
    counts: counts(),
    lastError: native.lastError ?? tracker.lastError ?? null,
  });
  const commands = {
    status: "Show helper and connection diagnostics",
    snapshot: "Summarize visible threads",
    start: "Start the helper",
    stop: "Stop the helper",
    restart: "Restart the helper",
    rebuild: "Rebuild and start the signed app",
  };
  bb.cli.register({
    name: "island",
    summary: "BB Island notch companion",
    commands: Object.entries(commands).map(([name, summary]) => ({
      name,
      summary,
      usage: "bb island " + name + (name === "status" || name === "snapshot" ? " [--json]" : ""),
    })),
    async run(argv) {
      const [name, ...args] = argv;
      if (!Object.hasOwn(commands, name) || args.some((a) => a !== "--json")) {
        return {
          exitCode: 1,
          stderr: "Usage: bb island status|snapshot|start|stop|restart|rebuild",
        };
      }
      const json = args.includes("--json");
      try {
        if (name === "snapshot") {
          const threads = tracker.threads.slice(0, 30).map((
            { id, title, status, activityKind, providerName, projectName },
          ) => ({
            id,
            title: title.slice(0, 100),
            status,
            activityKind,
            provider: providerName,
            projectName: projectName.slice(0, 80),
          }));
          return {
            exitCode: 0,
            stdout: json
              ? JSON.stringify({
                revision: revisions.revision,
                counts: counts(),
                threads,
              })
              : [
                `BB Island · ${tracker.threads.length} threads`,
                ...threads.map((t) =>
                  `${t.status.padEnd(15)} ${(t.provider || "—").padEnd(7)} ${t.title}  ·  ${t.projectName}`
                ),
              ].join("\n"),
          };
        }
        if (name === "start" || name === "stop") {
          const enabled = name === "start";
          if (settings.nativeEnabled !== enabled) {
            await handle.experimental_set({
              nativeEnabled: enabled,
            });
          }
          await native.control(name);
        } else if (name === "restart" || name === "rebuild") {
          if (!settings.nativeEnabled) await handle.experimental_set({ nativeEnabled: true });
          await native.control(name);
        }
        const s = status();
        return {
          exitCode: 0,
          stdout: json
            ? JSON.stringify(s)
            : `BB Island · ${
              s.running ? "running (PID " + s.pid + ")" : "stopped"
            } · revision ${s.revision}` +
              (s.lastError ? "\n" + s.lastError : ""),
        };
      } catch {
        return { exitCode: 1, stderr: native.lastError ?? "Could not change helper state" };
      }
    },
  });
}
