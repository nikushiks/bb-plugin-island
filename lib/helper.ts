import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";

// The root helper from agent-kit/root/zinit-harness-lock. A stale or edited copy is never used:
// its sha256 must equal this pin, which tests compare with agent-kit's zinit-harness-lock.sha256.
// LEGACY_HELPER_SHA256 is the previous installed unlock-only helper: harness-lock unlocks keep
// working on it while action grants stay dormant until Nika reinstalls the new helper.
export const ROOT_HELPER_PATH = "/usr/local/libexec/zinit-harness-lock";
export const HELPER_SHA256 = "57037dd4742c60640fccfdc16ed167e264a65858d6dcfacea2659782764d82f9";
export const LEGACY_HELPER_SHA256 = "7d16545af5ee8a4c91b95326c6f5938aecdc66887235704b896cbe132ab6d1d7";
export const HELPER_PARENTS = ["/", "/usr", "/usr/local", "/usr/local/libexec"];
export const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

export interface HelperCheck {
  path?: string;
  parents?: string[];
  sha256?: string | readonly string[];
  ownerUid?: number;
}

function safeDirectory(path: string, ownerUid: number) {
  const info = lstatSync(path);
  return info.isDirectory() && !info.isSymbolicLink() && info.uid === ownerUid && (info.mode & 0o022) === 0;
}

function verifyHelper(
  { path = ROOT_HELPER_PATH, parents = HELPER_PARENTS, ownerUid = 0 }: Omit<HelperCheck, "sha256">,
  accepted: readonly string[],
): string | null {
  let fd: number | undefined;
  try {
    if (!parents.every((dir) => safeDirectory(dir, ownerUid))) return null;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== ownerUid || (info.mode & 0o022) !== 0 || (info.mode & 0o111) === 0) return null;
    if (info.size > 1_000_000) return null;
    const hash = createHash("sha256"), chunk = Buffer.alloc(64 * 1024);
    for (let n; (n = readSync(fd, chunk, 0, chunk.length, null)) > 0;) hash.update(chunk.subarray(0, n));
    return accepted.includes(hash.digest("hex")) ? path : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * The installed root helper for Harness Lock unlocks, or null. Accepts both the latest helper and
 * the previous unlock-only helper during a reinstall transition.
 */
export function resolveUnlockHelper(opts: HelperCheck = {}): string | null {
  const accepted = opts.sha256 === undefined
    ? [HELPER_SHA256, LEGACY_HELPER_SHA256]
    : typeof opts.sha256 === "string"
    ? [opts.sha256]
    : opts.sha256;
  return verifyHelper(opts, accepted);
}

/**
 * The installed root helper for one-time action grants (`grant-action`), or null. Requires the
 * latest pinned helper; stays dormant on the legacy unlock-only helper until reinstall.
 */
export function resolveActionGrantHelper(opts: HelperCheck = {}): string | null {
  const accepted = opts.sha256 === undefined
    ? [HELPER_SHA256]
    : typeof opts.sha256 === "string"
    ? [opts.sha256]
    : opts.sha256;
  return verifyHelper(opts, accepted);
}
