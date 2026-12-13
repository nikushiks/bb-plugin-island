import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SYSTEM_PATH } from "./helper.ts";

const execute = promisify(execFile);
const options = { timeout: 5_000, env: { PATH: SYSTEM_PATH }, maxBuffer: 1024 * 1024 };

/** `CGSSessionScreenIsLocked` of the console session, read from the I/O Registry (no permission needed). */
export function parseScreenLocked(plist: string): boolean {
  return /<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(plist);
}

export interface Screen {
  isLocked(): Promise<boolean | null>;
  lock(): Promise<void>;
}

export const macScreen: Screen = {
  async isLocked() {
    try {
      const { stdout } = await execute("/usr/sbin/ioreg", ["-n", "Root", "-d1", "-a"], options);
      return parseScreenLocked(stdout);
    } catch {
      return null;
    }
  },
  async lock() {
    await execute("/usr/bin/pmset", ["displaysleepnow"], options);
  },
};
