import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";

// The root helper from agent-kit/root/zinit-harness-lock. A stale or edited copy is never used:
// its sha256 must equal this pin, which tests compare with agent-kit's zinit-harness-lock.sha256.
export const ROOT_HELPER_PATH = "/usr/local/libexec/zinit-harness-lock";
export const HELPER_SHA256 = "46cb001e096faeadf3e914f29f5e38ac961bb0a4be675a2d2c2ec0cff02ed7a5";
export const HELPER_PARENTS = ["/", "/usr", "/usr/local", "/usr/local/libexec"];
export const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

export interface HelperCheck {
  path?: string;
  parents?: string[];
  sha256?: string;
  ownerUid?: number;
}

function safeDirectory(path: string, ownerUid: number) {
  const info = lstatSync(path);
  return info.isDirectory() && !info.isSymbolicLink() && info.uid === ownerUid && (info.mode & 0o022) === 0;
}

/**
 * The installed root helper, or null. Every directory on its path must be a real root-owned
 * directory without group or world write; the file is opened without following links, checked
 * through that descriptor, and hashed from the same descriptor.
 */
export function resolveUnlockHelper({
  path = ROOT_HELPER_PATH, parents = HELPER_PARENTS, sha256 = HELPER_SHA256, ownerUid = 0,
}: HelperCheck = {}): string | null {
  let fd: number | undefined;
  try {
    if (!parents.every((dir) => safeDirectory(dir, ownerUid))) return null;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== ownerUid || (info.mode & 0o022) !== 0 || (info.mode & 0o111) === 0) return null;
    if (info.size > 1_000_000) return null;
    const hash = createHash("sha256"), chunk = Buffer.alloc(64 * 1024);
    for (let n; (n = readSync(fd, chunk, 0, chunk.length, null)) > 0;) hash.update(chunk.subarray(0, n));
    return hash.digest("hex") === sha256 ? path : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
