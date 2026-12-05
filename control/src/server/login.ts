import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { CommandError } from "./exec.ts";

/**
 * The login console for interactive workbenches (plan Phase 6).
 *
 * It is not a terminal. It runs exactly `claude auth login --claudeai` in the
 * workbench's rc container, shows the user the login link only if it is a
 * claude.ai (or claude.com) authorize URL, and sends back nothing but the code
 * the user pastes. Remote Control's own first-run prompts are answered with a
 * fixed set of keys (`KEYS`). Everything the container prints is untrusted:
 * the workbench is the agent's.
 */

export interface LoginChild {
  stdout: Readable;
  stderr: Readable;
  stdin: Writable;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "exit", listener: (code: number | null) => void): this;
}
export type Spawner = (cmd: string[]) => LoginChild;

export const defaultSpawner: Spawner = (cmd) => spawn(cmd[0]!, cmd.slice(1), { stdio: ["pipe", "pipe", "pipe"] });

/** Keys the console may send to Remote Control's tmux session, as tmux names them. */
export const KEYS = ["Enter", "y", "n", "1", "2", "3", "Up", "Down", "Escape"] as const;
export type ConsoleKey = (typeof KEYS)[number];

const AUTHORIZE = [
  { origin: "https://claude.ai", path: "/oauth/authorize" },
  { origin: "https://claude.com", path: "/cai/oauth/authorize" },
];
const CODE_RE = /^[A-Za-z0-9_#.~-]{10,1024}$/;
const MAX_OUTPUT = 64 * 1024;
const URL_WAIT_MS = 30_000;
const CODE_WAIT_MS = 90_000;
/** A login nobody finishes is ended. */
const IDLE_MS = 15 * 60_000;

/** The first claude.ai authorize URL in the output, or undefined. */
export function loginUrl(output: string): string | undefined {
  for (const m of output.matchAll(/https:\/\/[^\s"'<>`]+/g)) {
    let u: URL;
    try { u = new URL(m[0]); } catch { continue; }
    if (u.username || u.password || u.port) continue;
    // The query's shape changes between Claude Code versions (state=…, or one
    // opaque token), so only the page is checked, and that it has a query.
    if (AUTHORIZE.some((a) => u.origin === a.origin && u.pathname === a.path) && u.search.length > 1) return u.href;
  }
  return undefined;
}

export function checkCode(code: string): string {
  const c = code.trim();
  if (!CODE_RE.test(c)) throw new CommandError("That doesn't look like a login code: paste the code claude.ai showed");
  return c;
}

interface Session {
  child: LoginChild;
  output: string;
  url?: string;
  exit?: number | null;
  waiters: (() => void)[];
  timer: NodeJS.Timeout;
}

export class LoginConsole {
  private sessions = new Map<string, Session>();

  private readonly podman: string;
  private readonly spawner: Spawner;

  constructor(podman: string, spawner: Spawner = defaultSpawner) {
    this.podman = podman;
    this.spawner = spawner;
  }

  /** Start a login in `wb-<name>-rc`; resolves with the verified login URL. */
  async start(name: string): Promise<string> {
    this.cancel(name);
    const child = this.spawner([this.podman, "exec", "-i", "-e", "BROWSER=true", `wb-${name}-rc`,
      "claude", "auth", "login", "--claudeai"]);
    const s: Session = { child, output: "", waiters: [], timer: setTimeout(() => this.cancel(name), IDLE_MS) };
    s.timer.unref?.();
    const take = (b: Buffer | string) => {
      if (s.output.length < MAX_OUTPUT) s.output += String(b).slice(0, MAX_OUTPUT - s.output.length);
      s.url ??= loginUrl(s.output);
      this.wake(s);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("exit", (code) => { s.exit = code; clearTimeout(s.timer); this.wake(s); });
    this.sessions.set(name, s);
    await this.until(s, () => !!s.url || s.exit !== undefined, URL_WAIT_MS);
    if (!s.url) {
      this.cancel(name);
      throw new CommandError("The workbench didn't offer a claude.ai login link. Is it running?", 502);
    }
    return s.url;
  }

  /** Send the code; resolves when `claude auth login` has finished. */
  async submit(name: string, code: string): Promise<void> {
    const s = this.sessions.get(name);
    if (!s || s.exit !== undefined) throw new CommandError("No login is waiting for a code; start again", 409);
    const c = checkCode(code);
    s.child.stdin.write(`${c}\n`);
    await this.until(s, () => s.exit !== undefined, CODE_WAIT_MS);
    this.sessions.delete(name);
    clearTimeout(s.timer);
    if (s.exit === undefined) {
      s.child.kill("SIGTERM");
      throw new CommandError("The login didn't finish in time; start again", 504);
    }
  }

  cancel(name: string): void {
    const s = this.sessions.get(name);
    if (!s) return;
    this.sessions.delete(name);
    clearTimeout(s.timer);
    if (s.exit === undefined) s.child.kill("SIGTERM");
  }

  waiting(name: string): boolean {
    const s = this.sessions.get(name);
    return !!s && s.exit === undefined && !!s.url;
  }

  private wake(s: Session) {
    for (const w of s.waiters.splice(0)) w();
  }

  private until(s: Session, done: () => boolean, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const end = Date.now() + ms;
      const check = () => {
        if (done() || Date.now() >= end) { clearTimeout(t); resolve(); return; }
        s.waiters.push(check);
      };
      const t = setTimeout(() => { s.waiters = s.waiters.filter((w) => w !== check); resolve(); }, ms);
      t.unref?.();
      if (done()) { clearTimeout(t); resolve(); return; }
      s.waiters.push(check);
    });
  }
}
