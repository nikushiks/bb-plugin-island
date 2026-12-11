import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { access, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
const exec = promisify(execFile);

function bundledNativeRoot(fromUrl: string = import.meta.url): string | null {
  try {
    let dir = dirname(fileURLToPath(fromUrl));
    for (let step = 0; step < 5; step++) {
      const candidate = join(dir, "native");
      if (existsSync(join(dir, "package.json")) && existsSync(join(candidate, "Package.swift"))) {
        return candidate;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {}
  return null;
}

async function fingerprint(root: string) {
  const sources = join(root, "Sources");
  const files = (await readdir(sources, { recursive: true, withFileTypes: true })).filter((f) =>
    f.isFile() && f.name.endsWith(".swift")
  )
    .map((f) => relative(root, join(f.parentPath, f.name)));
  const hash = createHash("sha256");
  for (const path of ["Package.swift", "build.sh", ...files.sort()]) {
    hash.update(path).update("\0").update(await readFile(join(root, path))).update("\0");
  }
  return hash.digest("hex");
}
export class NativeService {
  pid: number | null = null;
  fingerprint: string | null = null;
  lastError: string | null = null;
  private child?: ChildProcess;
  private desired = false;
  private closed = false;
  private retries = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private queue: Promise<unknown> = Promise.resolve();
  private builder?: AbortController;
  private readonly bb: BbPluginApi;
  constructor(bb: BbPluginApi) {
    this.bb = bb;
  }
  private get dir() {
    return this.bb.storage.experimental_directory();
  }
  private get binary() {
    return join(this.dir, "BBIsland.app/Contents/MacOS/BBIsland");
  }
  private get pidFile() {
    return join(this.dir, "helper.pid");
  }
  private serial<T>(f: () => Promise<T>) {
    const p = this.queue.then(f);
    this.queue = p.catch(() => undefined);
    return p;
  }
  async activate(signal: AbortSignal, enabled: boolean) {
    if (signal.aborted) return;
    this.closed = false;
    const ended = new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => {
        this.closed = true;
        this.desired = false;
        this.builder?.abort();
        clearTimeout(this.timer);
        resolve();
      }, { once: true })
    );
    if (enabled) await this.control("start").catch(() => {});
    else await this.control("stop").catch(() => {});
    await ended;
    await this.control("stop");
  }
  control(action: "start" | "stop" | "restart" | "rebuild") {
    if (action === "stop") this.builder?.abort();
    return this.serial(async () => {
      clearTimeout(this.timer);
      if (this.closed && action !== "stop") return;
      this.desired = action !== "stop";
      this.retries = 0;
      if (action !== "start" || !this.child) await this.terminate();
      if (this.desired && !this.child && process.platform === "darwin") {
        try {
          await this.launch(action === "rebuild");
        } catch {
          this.lastError = this.lastError ?? "Native helper launch failed";
          throw new Error(this.lastError);
        }
      }
    });
  }
  private async owns(pid: number) {
    if (!Number.isSafeInteger(pid) || pid < 2) return false;
    try {
      return (await exec("/bin/ps", ["-ww", "-p", String(pid), "-o", "comm="])).stdout.trim() ===
        this.binary;
    } catch {
      return false;
    }
  }
  private async terminate() {
    const child = this.child;
    this.child = undefined;
    this.pid = null;
    const stored = Number(await readFile(this.pidFile, "utf8").catch(() => ""));
    for (const pid of new Set([child?.pid, stored])) {
      if (!pid || !await this.owns(pid)) continue;
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        continue;
      }
      for (let i = 0; i < 20 && await this.owns(pid); i++) await delay(100);
      if (await this.owns(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
    await unlink(this.pidFile).catch(() => {});
  }
  private async launch(force: boolean) {
    let root = bundledNativeRoot();
    if (!root) {
      const { resolved } = await this.bb.sdk.plugins.getSource({ pluginId: this.bb.pluginId });
      if (resolved.startsWith("path:") && isAbsolute(resolved.slice(5))) {
        root = join(resolved.slice(5), "native");
      }
    }
    if (!root) {
      throw new Error("Native helper sources not found in plugin package");
    }
    this.fingerprint = await fingerprint(root);
    const stamp = join(this.dir, "native.sha256");
    const childEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      HOME: process.env.HOME,
      LANG: "en_US.UTF-8",
    };
    if (
      force || this.fingerprint !== await readFile(stamp, "utf8").catch(() => "") ||
      !await access(this.binary).then(() => true, () => false)
    ) {
      this.builder = new AbortController();
      try {
        await exec("/bin/bash", [join(root, "build.sh"), this.dir], {
          cwd: root,
          env: childEnv,
          signal: this.builder.signal,
          timeout: 180000,
        });
      } catch {
        this.lastError = "Swift build or bundle signing failed";
        throw new Error(this.lastError);
      } finally {
        this.builder = undefined;
      }
      await writeFile(stamp, this.fingerprint);
    }
    if (this.closed || !this.desired) return;
    const base = new URL(this.bb.server.loopbackBaseUrl);
    if (
      base.protocol !== "http:" || base.hostname !== "127.0.0.1" || base.username || base.password
    ) throw new Error("Loopback required");
    const endpoint =
      new URL("/api/v1/plugins/" + encodeURIComponent(this.bb.pluginId) + "/http", base).href;
    const { token } = await this.bb.sdk.plugins.token({ pluginId: this.bb.pluginId });
    if (this.closed || !this.desired) return;
    const proc = spawn(this.binary, [], {
      stdio: ["pipe", "ignore", "ignore"],
      env: childEnv,
      cwd: this.dir,
    });
    this.child = proc;
    const since = Date.now();
    const onExit = (code: number | null) => {
      if (this.child !== proc) return;
      this.child = undefined;
      this.pid = null;
      if (this.closed || !this.desired || code === 0) return;
      this.lastError = "Helper exited unexpectedly";
      if (Date.now() - since >= 60000) this.retries = 0;
      if (this.retries >= 5) {
        this.lastError = "Helper stopped after five restart attempts";
        return;
      }
      const ms = 500 * 2 ** this.retries++;
      this.timer = setTimeout(() => {
        void this.serial(async () => {
          if (!this.closed && this.desired && !this.child) await this.launch(false);
        }).catch(() => {
          this.lastError = "Helper restart failed";
        });
      }, ms);
    };
    proc.on("exit", onExit);
    proc.once("error", () => onExit(null));
    proc.stdin.on("error", () => {});
    await new Promise<void>((ok, fail) => {
      proc.once("spawn", ok);
      proc.once("error", fail);
    });
    this.pid = proc.pid ?? null;
    try {
      await writeFile(this.pidFile + ".tmp", String(this.pid), { mode: 0o600 });
      await rename(this.pidFile + ".tmp", this.pidFile);
      proc.stdin.end(
        JSON.stringify({ endpoint, token, lockPath: join(this.dir, "helper.lock") }) + "\n",
      );
    } catch {
      proc.kill();
      throw new Error("Could not initialize native helper");
    }
    this.lastError = null;
  }
}
