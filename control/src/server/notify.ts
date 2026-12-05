// Push notifications through ntfy. Off until the user turns them on.
//
// The topic is the only secret: anyone who knows it can read the messages, so
// it is random, generated here, and shown only in the control panel. Messages
// hold the workbench name and the kind of event: never text an agent wrote
// (hosts, names, reasons, questions), and no links.
import { randomBytes } from "node:crypto";
import { chmodSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NotifyInfo } from "../shared/types.ts";
import { CommandError } from "./exec.ts";
import { readJson } from "./state.ts";

export type NotifyEvent = "egress" | "secret" | "repo" | "variable" | "question" | "preview" | "blocked" | "locked" | "merge" | "done" | "review" | "test";

const TEXT: Record<NotifyEvent, string> = {
  egress: "network access request",
  secret: "credential request",
  repo: "repository access request",
  variable: "variable request",
  question: "question for you",
  preview: "preview request",
  blocked: "run is blocked",
  locked: "locked by the kill switch",
  merge: "pull request needs you",
  done: "run finished without a PR: check it",
  review: "release review found problems",
  test: "test notification",
};
const MAX_TRIES = 10;
const MAX_QUEUE = 50;

interface Saved { enabled: boolean; topic?: string }

export class Notifier {
  private path: string;
  private server: string;
  private fetchFn: typeof fetch;
  private saved: Saved;
  private queue: { body: string; tries: number }[] = [];
  private error?: string;

  constructor(dataDir: string, server: string, fetchFn: typeof fetch = fetch) {
    this.path = join(dataDir, "notify.json");
    this.server = server.replace(/\/$/, "");
    this.fetchFn = fetchFn;
    this.saved = readJson<Saved>(this.path, { enabled: false });
  }

  private save(next: Saved): void {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(next) + "\n", { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
    this.saved = next;
  }

  info(): NotifyInfo {
    const { enabled, topic } = this.saved;
    return { enabled, server: this.server, ...(enabled ? { topic } : {}), ...(this.error ? { error: this.error } : {}) };
  }

  /** Turn on (keeps the topic), off, or move to a new topic. */
  set(action: "on" | "off" | "new-topic"): void {
    this.queue = [];
    this.error = undefined;
    const topic = action === "new-topic" || !this.saved.topic ? randomBytes(20).toString("hex") : this.saved.topic;
    this.save({ enabled: action !== "off", topic });
  }

  private async post(body: string): Promise<void> {
    const res = await this.fetchFn(`${this.server}/${this.saved.topic}`, {
      method: "POST", body, headers: { Title: "Workbench" }, redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`ntfy answered ${res.status}`);
  }

  private message(workbench: string, event: NotifyEvent): string {
    return workbench ? `${workbench}: ${TEXT[event]}` : TEXT[event];
  }

  add(workbench: string, event: NotifyEvent): void {
    if (!this.saved.enabled) return;
    this.queue = [...this.queue, { body: this.message(workbench, event), tries: 0 }].slice(-MAX_QUEUE);
  }

  /** Send what is queued. Failures stay queued for the next call, up to a limit. */
  async flush(): Promise<void> {
    while (this.queue.length) {
      const m = this.queue[0]!;
      try {
        await this.post(m.body);
        this.error = undefined;
        if (this.queue[0] === m) this.queue.shift();
      } catch (e) {
        this.error = reason(e);
        if (++m.tries >= MAX_TRIES && this.queue[0] === m) this.queue.shift();
        return;
      }
    }
  }

  async test(): Promise<void> {
    if (!this.saved.enabled) throw new CommandError("turn notifications on first");
    try {
      await this.post(this.message("", "test"));
      this.error = undefined;
    } catch (e) {
      this.error = reason(e);
      throw new CommandError(`could not send: ${this.error}`, 502);
    }
  }
}

/** Never the URL: it holds the topic. */
function reason(e: unknown): string {
  const m = (e as Error).message;
  return m.startsWith("ntfy answered") ? m : "the ntfy server could not be reached";
}
