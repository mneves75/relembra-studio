import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { CliRunner } from "./types.js";

const execFileAsync = promisify(execFile);

/** Run a program without a shell. A failure or timeout becomes a result, never an exception. */
export function createCliRunner(defaults: {
  readonly timeoutMs: number;
  readonly maxBuffer: number;
  readonly env: (extra?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
}): CliRunner {
  return async (cmd, args, options) => {
    try {
      const { stdout, stderr } = await execFileAsync(cmd, [...args], {
        cwd: options?.cwd,
        timeout: options?.timeoutMs ?? defaults.timeoutMs,
        maxBuffer: defaults.maxBuffer,
        env: defaults.env(options?.env),
      });
      return { code: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
      return {
        code: typeof e.code === "number" ? e.code : 1,
        stdout: e.stdout ?? "",
        stderr: e.stderr ?? e.message ?? "",
      };
    }
  };
}
