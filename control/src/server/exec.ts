import { execFile } from "node:child_process";

export interface ExecResult { code: number; stdout: string; stderr: string }
export type Exec = (cmd: string[], opts?: { input?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }) => Promise<ExecResult>;

/** Run a command without a shell. Never rejects; check `code`. */
export const execCommand: Exec = (cmd, opts = {}) =>
  new Promise((resolve) => {
    const [file, ...args] = cmd;
    const child = execFile(file!, args, {
      timeout: opts.timeoutMs ?? 120_000,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, ...opts.env },
    }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    else child.stdin?.end();
  });

export class CommandError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

/** Serialize work per key (one workbench, or global state files). */
export class Locks {
  private tails = new Map<string, Promise<unknown>>();
  run<T>(key: string, f: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.then(f, f);
    this.tails.set(key, next.catch(() => undefined));
    return next;
  }
}

/** Last line of wb's stderr ("wb: ..."), for error messages shown in the UI. */
export function wbError(r: ExecResult): string {
  const line = (r.stderr || r.stdout).trim().split("\n").filter(Boolean).pop() ?? "command failed";
  return line.replace(/^wb: /, "").slice(0, 500);
}
