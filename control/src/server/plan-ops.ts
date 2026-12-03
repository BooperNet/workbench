// What the user can do with plans and their issues, and what the UI shows.
//
// Everything the user writes goes to GitHub with their own token. An approval
// is saved last and covers exactly what they wrote, so if GitHub fails halfway
// or someone edits the issue in between, it isn't scheduled.
import { createHash } from "node:crypto";
import type { WorkbenchSpec } from "../shared/types.ts";
import { CommandError } from "./exec.ts";
import type { PlanData, PlanGitHub, PlanIssueData, Priority, ProjectInfo } from "./plan-github.ts";
import { isSingle, type Attempt, type Plans, type Queue, type StoredPlan } from "./plans.ts";
import {
  approvalOf, contentHash, contentOf, queueOrder, statusOf,
  type Approval, type Content, type IssueRef, type QueueState, type QuotaSettings, type Reading,
} from "./schedule.ts";

/** Who did something on GitHub. An agent's workbench is a best guess. */
export interface Actor {
  by: string; // "you", "agent:<workbench>", "agent" (unknown which), "github:<login>"
  at: string;
  runId?: string;
}

export interface IssueView {
  ref: IssueRef;
  repo: string;
  number: number;
  title: string;
  body: string;
  blockedBy: IssueRef[];
  priority: Priority;
  state: QueueState;
  why?: string;
  approval: Approval;
  approved?: { content: Content; at: string };
  /** Identifies the version shown. Sent back when approving or editing it. */
  hash: string;
  origin: Actor;
  lastEdit?: Actor;
  attempt?: Attempt;
  pr?: string;
}

export interface PlanView {
  id: string;
  title: string;
  body: string;
  parent: { repo: string; number: number };
  /** Identifies the title and description shown. */
  hash?: string;
  project?: ProjectInfo;
  workbench: string;
  setup: WorkbenchSpec;
  scheduler: "running" | "paused";
  note?: string;
  /** Set if GitHub couldn't be read. The issues are then old or missing. */
  error?: string;
  updated?: string;
  issues: IssueView[]; // in queue order
}

/** An issue outside any plan, queued for a workbench the user picked. */
export interface StandaloneView {
  id: string;
  workbench: string;
  scheduler: "running" | "paused";
  note?: string;
  /** Set if GitHub couldn't be read. The issue is then old or missing. */
  error?: string;
  updated?: string;
  /** Missing until it has been read once. */
  issue?: IssueView;
  repo: string;
  number: number;
  priority: Priority;
}

export interface UnplannedView {
  ref: IssueRef;
  repo: string;
  number: number;
  title: string;
  body: string;
  labels: string[];
  origin: Actor;
  hash: string;
}

export interface UsageView {
  reading?: Reading;
  settings: QuotaSettings;
  /** Scheduled and user-started runs starting or going now. */
  running: number;
  holding?: string;
}

export interface IssueInput {
  title: string;
  body: string;
  blockedBy: IssueRef[];
  priority: Priority;
}

/** Where to move an issue: another plan, or the standalone queue with a workbench. */
export type MoveTarget = { plan: string; priority: Priority } | { workbench: string; priority: Priority };

export interface OpenIssueData {
  id: string; databaseId: number; repo: string; number: number;
  title: string; body: string; labels: string[]; author: string; created: string;
  /** The issue it's a sub-issue of. */
  parent?: IssueRef;
}

export interface OpsDeps {
  plans: Plans;
  github: Pick<PlanGitHub, "createIssue" | "updateIssue" | "closeNotPlanned" | "closeIssue" | "addSubIssue" | "removeSubIssue" | "deleteItem"
    | "dependencies" | "setDependencies" | "createProject" | "listProjects" | "ensureFields" | "addItem" | "setFields" | "moveItem" | "issue"
    | "openIssues" | "readIssue">;
  userLogin: string;
  owner(): Promise<string>;
  repos(): Promise<string[]>;
  createWorkbench(name: string, setup: WorkbenchSpec): Promise<void>;
  /** Make a workbench's setup exactly this. */
  applySetup(name: string, setup: WorkbenchSpec): Promise<void>;
  isHeadless(name: string): boolean;
  /** The repositories a workbench can reach, or undefined if there is no such workbench. */
  workbenchRepos(name: string): string[] | undefined;
  /** The planner workbench: it only reads, and is never a plan's workbench. */
  isPlanner(name: string): boolean;
  actor(login: string, at: string, repo: string, number: number): Actor;
  prOf(workbench: string, runId: string): string | undefined;
  reading(): Reading | undefined;
  audit(action: string, target: string, detail?: string): void;
}

const REF_RE = /^([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)#([1-9][0-9]{0,8})$/;

export function parseRef(ref: string): { repo: string; number: number } {
  const m = REF_RE.exec(ref);
  if (!m) throw new CommandError(`not an issue: ${ref.slice(0, 100)}`);
  return { repo: m[1]!, number: Number(m[2]) };
}

/** For text outside the queue: plan descriptions and unplanned issues. */
export function textHash(title: string, body: string): string {
  return createHash("sha256").update(JSON.stringify([title, body])).digest("hex");
}

const CHANGED = "it has changed on GitHub since you opened it; look at it again";

export class PlanOps {
  private d: OpsDeps;
  private unplannedCache?: { at: number; issues: Promise<OpenIssueData[]> };

  constructor(deps: OpsDeps) { this.d = deps; }

  // --- what the UI shows ------------------------------------------------------------

  views(): PlanView[] {
    return this.d.plans.list().map((p) => {
      const c = this.d.plans.cached(p.id);
      const data = c?.data;
      return {
        id: p.id, title: data?.parent.title ?? `${p.parent.repo}#${p.parent.number}`, body: data?.parent.body ?? "",
        parent: { repo: p.parent.repo, number: p.parent.number },
        hash: data && textHash(data.parent.title, data.parent.body),
        project: data?.project, workbench: p.workbench, setup: p.setup, scheduler: p.scheduler,
        note: p.note ?? (data && !data.parent.open ? "The parent issue is closed, so nothing is scheduled." : undefined),
        error: c?.error, updated: data && c ? new Date(c.at).toISOString() : undefined,
        issues: queueOrder(data?.issues ?? []).map((i) => this.issueView(p, i)),
      };
    });
  }

  singles(): StandaloneView[] {
    return this.d.plans.singles().map((q) => {
      const c = this.d.plans.cachedSingle(q.id);
      return {
        id: q.id, workbench: q.workbench, scheduler: q.scheduler, note: q.note, error: c?.error, repo: q.issue.repo, number: q.issue.number,
        priority: q.priority, updated: c?.issue ? new Date(c.at).toISOString() : undefined,
        ...(c?.issue ? { issue: this.issueView(q, c.issue) } : {}),
      };
    });
  }

  private issueView(p: Queue, i: PlanIssueData): IssueView {
    const r = p.records[i.ref];
    const content = contentOf(i);
    const status = statusOf(i, r, this.d.userLogin, (ref) => this.d.plans.isMerged(ref));
    return {
      ref: i.ref, repo: i.repo, number: i.number, ...content, priority: i.priority,
      ...status, approval: approvalOf(i, r), approved: r?.approved, hash: contentHash(content),
      origin: this.d.actor(i.author, i.created, i.repo, i.number),
      lastEdit: i.edited ? this.d.actor(i.editor ?? "", i.edited, i.repo, i.number) : undefined,
      attempt: r?.attempt, pr: r?.attempt?.runId ? this.d.prOf(r.attempt.workbench, r.attempt.runId) : undefined,
    };
  }

  usage(): UsageView {
    return {
      reading: this.d.reading(), settings: this.d.plans.quota(), running: this.d.plans.inProgress(), holding: this.d.plans.holding,
    };
  }

  /** Open issues in no plan and not standalone. Empty until every plan has been read once. */
  async unplanned(maxAgeMs = 60_000): Promise<UnplannedView[]> {
    const plans = this.d.plans.list();
    const planned = new Set([...plans.map((p) => key(p.parent)), ...this.d.plans.singles().map((q) => key(q.issue))]);
    for (const p of plans) {
      const data = this.d.plans.cached(p.id)?.data;
      if (!data) return []; // its issues would look unplanned
      for (const i of data.issues) planned.add(key(i));
    }
    if (!this.unplannedCache || Date.now() - this.unplannedCache.at >= maxAgeMs) {
      // Failures are kept as well: the page asks every few seconds.
      const issues = this.d.repos().then((repos) => Promise.all(repos.map((r) => this.d.github.openIssues(r)))).then((l) => l.flat());
      this.unplannedCache = { at: Date.now(), issues };
    }
    return (await this.unplannedCache.issues).filter((i) => !planned.has(key(i))).map((i) => ({
      ref: `${i.repo}#${i.number}`, repo: i.repo, number: i.number, title: i.title, body: i.body, labels: i.labels,
      origin: this.d.actor(i.author, i.created, i.repo, i.number), hash: textHash(i.title, i.body),
    })).sort((a, b) => b.origin.at.localeCompare(a.origin.at));
  }

  async projects(): Promise<ProjectInfo[]> {
    return this.d.github.listProjects(await this.d.owner());
  }

  // --- plans --------------------------------------------------------------------------

  async createPlan(email: string, input: {
    title: string; body: string; repo: string; project: { id: string } | { title: string };
    workbench?: { name: string; create: boolean }; setup: WorkbenchSpec;
  }): Promise<{ id: string; warning?: string }> {
    const title = input.title.trim();
    if (!title) throw new CommandError("give the plan a title");
    await this.managed(input.repo);
    // Check what we can before anything is created on GitHub.
    const wb = input.workbench;
    if (wb) {
      this.notPlanner(wb.name);
      this.d.plans.checkLinks({ workbench: wb.name });
      if (!wb.create && !this.d.isHeadless(wb.name)) throw new CommandError(`${wb.name} isn't a headless workbench`);
    }
    const created: string[] = [];
    let plan: StoredPlan;
    try {
      let projectId: string;
      if ("id" in input.project) {
        const { id } = input.project;
        if (!(await this.projects()).some((p) => p.id === id)) throw new CommandError("no such Project", 404);
        projectId = id;
      } else {
        const made = await this.d.github.createProject(email, await this.d.owner(), input.project.title.trim() || title);
        created.push(`the Project ${made.url}`);
        projectId = made.id;
      }
      const fields = await this.d.github.ensureFields(email, projectId);
      const parent = await this.d.github.createIssue(email, input.repo, title, input.body);
      created.push(`the issue ${parent.repo}#${parent.number}`);
      plan = this.d.plans.add({
        parent: { id: parent.id, repo: parent.repo, number: parent.number }, projectId, fields, setup: input.setup, workbench: "",
      });
    } catch (e) {
      if (!created.length) throw e;
      throw new CommandError(`${(e as Error).message}. Already created on GitHub: ${created.join(" and ")}.`, (e as CommandError).status ?? 500);
    }
    this.d.audit("created plan", title, created.join(", "));
    const problems: string[] = [];
    if (wb) {
      try {
        if (wb.create) {
          await this.d.createWorkbench(wb.name, input.setup);
          this.d.plans.link(plan.id, wb.name);
        } else {
          await this.link(plan.id, wb.name);
        }
      } catch (e) {
        problems.push(`The plan was created, but not its workbench link: ${(e as Error).message}`);
      }
    }
    await this.refresh(plan.id);
    return { id: plan.id, ...(problems.length ? { warning: problems[0] } : {}) };
  }

  async editPlan(email: string, id: string, input: { title: string; body: string; hash: string }): Promise<void> {
    const { parent } = await this.d.plans.read(id);
    if (textHash(parent.title, parent.body) !== input.hash) throw new CommandError(CHANGED, 409);
    if (!input.title.trim()) throw new CommandError("give the plan a title");
    await this.d.github.updateIssue(email, parent.repo, parent.number, { title: input.title.trim(), body: input.body });
    this.d.audit("edited plan", input.title.trim());
    await this.refresh(id);
  }

  /** Applied to the workbench first: if that fails, the plan keeps its old setup. */
  async setSetup(id: string, setup: WorkbenchSpec): Promise<void> {
    const { workbench } = this.d.plans.get(id);
    if (!setup.grants.length) throw new CommandError("a plan needs at least one repository");
    if (workbench) await this.d.applySetup(workbench, setup);
    this.d.plans.setSetup(id, setup);
    this.d.audit("changed plan setup", this.title(id), workbench ? `applied to ${workbench}` : "no linked workbench");
  }

  /** The plan's setup replaces the workbench's own. */
  async link(id: string, workbench: string): Promise<void> {
    const plan = this.d.plans.get(id);
    this.notPlanner(workbench);
    if (plan.workbench) throw new CommandError(`the plan already uses ${plan.workbench}; unlink it first`);
    if (!this.d.isHeadless(workbench)) throw new CommandError(`${workbench} isn't a headless workbench`);
    this.d.plans.checkLinks({ workbench }, id);
    await this.d.applySetup(workbench, plan.setup);
    this.d.plans.link(id, workbench);
    this.d.audit("linked workbench to plan", `${workbench} → ${this.title(id)}`, "setup replaced by the plan's");
  }

  /** The workbench keeps its current setup, and the plan stops. */
  unlink(id: string): void {
    const { workbench } = this.d.plans.get(id);
    if (!workbench) return;
    this.d.plans.unlink(id);
    this.d.audit("unlinked workbench from plan", `${workbench} from ${this.title(id)}`);
  }

  /**
   * Close the plan on GitHub as the user, then forget it. "completed": the
   * plan is done, and so are its open issues. "not_planned": it is deleted,
   * and its open issues close as not planned. Issues closed before keep
   * their reason. Refused while one of its runs is going; the scheduler is
   * paused first, so none can start meanwhile. Returns the plan's workbench.
   */
  async closePlan(email: string, id: string, reason: "completed" | "not_planned" | "forget"): Promise<{ workbench: string; closed: number }> {
    const plan = this.d.plans.get(id);
    if (reason === "forget") {
      // For a plan whose issues can't be read any more: GitHub isn't changed.
      const title = this.title(id);
      this.d.plans.remove(id);
      this.unplannedCache = undefined;
      this.d.audit("removed plan", title, `${plan.parent.repo}#${plan.parent.number}${plan.workbench ? `, ${plan.workbench} is standalone now` : ""}; nothing changed on GitHub`);
      return { workbench: plan.workbench, closed: 0 };
    }
    this.d.plans.checkIdle(id);
    if (plan.scheduler === "running") this.d.plans.setScheduler(id, "paused");
    const data = await this.d.plans.read(id);
    const title = data.parent.title;
    // Checked again: a run could have started while GitHub was read.
    this.d.plans.checkIdle(id);
    const open = [
      ...data.issues.filter((i) => !i.closed).map((i) => ({ ref: i.ref, repo: i.repo, number: i.number })),
      ...(data.parent.open ? [{ ref: `${data.parent.repo}#${data.parent.number}`, repo: data.parent.repo, number: data.parent.number }] : []),
    ];
    const failed: string[] = [];
    let closed = 0;
    // The parent goes last: if something fails, the plan still reads as open.
    for (const i of open) {
      try {
        await this.d.github.closeIssue(email, i.repo, i.number, reason);
        closed++;
      } catch (e) {
        failed.push(`${i.ref}: ${(e as Error).message.slice(0, 200)}`);
      }
    }
    const what = reason === "completed" ? "completed" : "not planned";
    if (failed.length) {
      this.d.audit(reason === "completed" ? "couldn't complete plan" : "couldn't delete plan", title,
        `closed ${closed} of ${open.length} as ${what}; failed: ${failed.join("; ")}`);
      await this.refresh(id);
      throw new CommandError(`Closed ${closed} of ${open.length} issues as ${what}, but not ${failed.join("; ")}. The plan is paused and kept; try again.`, 424);
    }
    this.d.plans.remove(id);
    this.unplannedCache = undefined;
    this.d.audit(reason === "completed" ? "completed plan" : "deleted plan", title,
      `${data.parent.repo}#${data.parent.number}; closed ${closed} issue${closed === 1 ? "" : "s"} as ${what}${plan.workbench ? `; ${plan.workbench} is standalone now` : ""}`);
    return { workbench: plan.workbench, closed };
  }

  setScheduler(id: string, scheduler: "running" | "paused"): void {
    this.d.plans.setScheduler(id, scheduler);
    const what = isSingle(this.d.plans.queue(id)) ? "standalone issue" : "plan";
    this.d.audit(scheduler === "running" ? `resumed ${what}` : `paused ${what}`, this.title(id));
  }

  setQuota(q: QuotaSettings): void {
    this.d.plans.setQuota(q);
    this.d.audit("changed usage settings", "scheduler",
      `reserve ${q.reservePct.five_hour}% and ${q.reservePct.seven_day}%, ${q.maxRuns} run${q.maxRuns === 1 ? "" : "s"} at once`);
  }

  // --- issues ---------------------------------------------------------------------------

  async approve(id: string, ref: IssueRef, hash: string): Promise<void> {
    await this.d.plans.approve(id, ref, hash);
    this.d.audit("approved issue", ref, this.title(id));
    await this.refresh(id);
  }

  async createIssue(email: string, id: string, repo: string, input: IssueInput): Promise<IssueRef> {
    const want = clean(input);
    if (!this.d.plans.get(id).setup.grants.some((g) => g.repo.toLowerCase() === repo.toLowerCase())) {
      throw new CommandError(`${repo} isn't in the plan's setup`);
    }
    const data = await this.d.plans.read(id);
    checkDependencies(data.issues, want.blockedBy);
    const deps = await this.ids(want.blockedBy);
    const made = await this.d.github.createIssue(email, repo, want.title, want.body);
    const ref = `${made.repo}#${made.number}`;
    try {
      await this.place(email, id, data, made, want, deps);
    } catch (e) {
      await this.refresh(id);
      throw new CommandError(`${ref} was created but not fully added to the plan, and isn't approved: ${(e as Error).message}`, 424);
    }
    this.d.audit("created issue", ref, `in ${this.title(id)}, approved`);
    await this.refresh(id);
    return ref;
  }

  /**
   * Put an issue in the plan with these details, and approve exactly that.
   * Without `deps`, its dependencies stay as they are; without `approve`, it
   * arrives unapproved.
   */
  private async place(email: string, id: string, data: PlanData, issue: { id: string; databaseId: number; repo: string; number: number },
    want: Content & { priority: Priority }, deps: number[] | undefined, move = false, approve = true): Promise<void> {
    const plan = this.d.plans.get(id);
    if (deps) await this.d.github.setDependencies(email, issue, deps);
    const item = await this.d.github.addItem(email, plan.projectId, issue.id);
    await this.d.github.setFields(email, plan.projectId, item, plan.fields, { priority: want.priority });
    await this.d.github.addSubIssue(email, data.parent, issue.databaseId, move);
    const { priority: _, ...content } = want;
    if (approve) this.d.plans.saveApproved(id, `${issue.repo}#${issue.number}`, content);
  }

  /** Save the user's version to GitHub and approve it. */
  async editIssue(email: string, id: string, ref: IssueRef, hash: string, input: IssueInput): Promise<void> {
    const want = clean(input);
    const { issues, issue } = await this.seen(id, ref, hash);
    // Dependencies from outside the plan can stay, but not be added here.
    checkDependencies(issues, want.blockedBy, issue);
    await this.write(email, id, issue, want, want.priority);
    this.d.audit("edited issue", ref, `${this.title(id)}, approved`);
    await this.refresh(id);
  }

  /** Put the approved version back on GitHub. `hash` is the version it undoes. */
  async revert(email: string, id: string, ref: IssueRef, hash: string): Promise<void> {
    const approved = this.d.plans.queue(id).records[ref]?.approved?.content;
    if (!approved) throw new CommandError("there is no approved version");
    const { issue } = await this.seen(id, ref, hash);
    await this.write(email, id, issue, approved);
    this.d.audit("reverted issue", ref, "to the approved version");
    await this.refresh(id);
  }

  private async write(email: string, id: string, issue: PlanIssueData, want: Content, priority?: Priority): Promise<void> {
    const q = this.d.plans.queue(id);
    const now = contentOf(issue);
    if (contentHash({ ...now, title: "", body: "" }) !== contentHash({ ...want, title: "", body: "" })) {
      await this.d.github.setDependencies(email, issue, await this.ids(want.blockedBy));
    }
    if (now.title !== want.title || now.body !== want.body) {
      await this.d.github.updateIssue(email, issue.repo, issue.number, { title: want.title, body: want.body });
    }
    if (isSingle(q)) {
      // A standalone issue's priority is ours, not a Project field.
      if (priority && priority !== q.priority) this.d.plans.setPriority(id, priority);
    } else {
      const item = issue.itemId ?? await this.d.github.addItem(email, q.projectId, issue.id);
      if (priority && (priority !== issue.priority || !issue.itemId)) await this.d.github.setFields(email, q.projectId, item, q.fields, { priority });
    }
    const { title, body, blockedBy } = want;
    this.d.plans.saveApproved(id, issue.ref, { title, body, blockedBy });
  }

  /** Move an issue past its neighbour with the same priority. */
  async move(email: string, id: string, ref: IssueRef, dir: "up" | "down"): Promise<void> {
    const data = await this.d.plans.read(id);
    const issue = find(data, ref);
    const peers = queueOrder(data.issues.filter((i) => !i.closed && i.priority === issue.priority));
    const other = peers[peers.findIndex((i) => i.ref === ref) + (dir === "up" ? -1 : 1)];
    if (!other) return;
    if (!issue.itemId || !other.itemId) throw new CommandError("both issues must be in the Project first; edit and save the one that isn't");
    const order = data.itemOrder.filter((x) => x !== issue.itemId);
    const after = dir === "down" ? other.itemId : order[order.indexOf(other.itemId) - 1];
    await this.d.github.moveItem(email, this.d.plans.get(id).projectId, issue.itemId, after);
    this.d.audit("moved issue", ref, dir);
    await this.refresh(id);
  }

  /**
   * Take an issue out of a plan, without changing the issue. Its approval goes
   * first: if GitHub fails after that, it's still in the plan but can't run,
   * and this can be tried again.
   */
  async removeIssue(email: string, id: string, ref: IssueRef): Promise<void> {
    if (isSingle(this.d.plans.queue(id))) {
      this.removeStandalone(id);
      return;
    }
    const data = await this.d.plans.read(id);
    const issue = find(data, ref);
    const plan = this.d.plans.get(id);
    this.d.plans.forget(id, ref);
    // Unlinking is last: once that's done, the issue can't be found in the plan.
    if (issue.itemId) await this.d.github.deleteItem(email, plan.projectId, issue.itemId);
    await this.d.github.removeSubIssue(email, data.parent, issue.databaseId);
    this.unplannedCache = undefined;
    this.d.audit("removed issue from plan", ref, `${this.title(id)}, and its approval`);
    await this.refresh(id);
  }

  async runNow(id: string, ref: IssueRef): Promise<{ id: string }> {
    const run = await this.d.plans.runNow(id, ref);
    this.d.audit("started run", `${this.d.plans.queue(id).workbench} · ${ref}`, `approved version, run ${run.id}`);
    return run;
  }

  /**
   * Close an issue as the user (never the App, so isDone recognises it).
   * "completed" marks it done, and issues that depend only on it can start.
   * "not_planned" deletes it from the queue as well: it can be reopened on GitHub.
   */
  async closeIssue(email: string, id: string, ref: IssueRef, hash: string, reason: "completed" | "not_planned"): Promise<void> {
    this.d.plans.checkNotRunning(id, ref);
    const { issue } = await this.seen(id, ref, hash, true);
    if (issue.closed) throw new CommandError("the issue is already closed", 409);
    // Checked again: a run could have started while GitHub was read.
    this.d.plans.checkNotRunning(id, ref);
    await this.d.github.closeIssue(email, issue.repo, issue.number, reason);
    this.d.audit(reason === "completed" ? "marked issue as done" : "deleted issue", ref,
      reason === "completed" ? `${this.title(id)}, closed as completed` : `${this.title(id)}, closed as not planned and taken out`);
    if (reason === "not_planned") {
      try {
        await this.removeIssue(email, id, ref);
      } catch (e) {
        await this.refresh(id);
        throw new CommandError(`${ref} was closed as not planned, but is still in the queue: ${(e as Error).message}. Remove it again.`, 424);
      }
    }
    await this.refresh(id);
  }

  /**
   * Move an issue to another plan, or to the standalone queue. It keeps its
   * approval only if the version the user saw is the approved one, and keeps
   * its dependencies on GitHub. The target is checked before anything changes.
   */
  async moveIssue(email: string, from: string, ref: IssueRef, hash: string, to: MoveTarget): Promise<string> {
    this.d.plans.checkNotRunning(from, ref);
    const source = this.d.plans.queue(from);
    const { issue } = await this.seen(from, ref, hash, true);
    if (issue.closed) throw new CommandError("the issue is closed", 409);
    const approved = approvalOf(issue, source.records[ref]) === "approved";
    let target: PlanData | undefined;
    if ("plan" in to) {
      if (to.plan === from) throw new CommandError("it is already in that plan", 409);
      if (!this.d.plans.get(to.plan).setup.grants.some((g) => g.repo.toLowerCase() === issue.repo.toLowerCase())) {
        throw new CommandError(`${issue.repo} isn't in that plan's setup`);
      }
      target = await this.d.plans.read(to.plan);
    } else {
      this.standaloneWorkbench(to.workbench, issue.repo);
      if (isSingle(source)) throw new CommandError("it is already a standalone issue", 409);
    }
    this.d.plans.checkNotRunning(from, ref);
    await this.removeIssue(email, from, ref);
    let id: string;
    try {
      if (target && "plan" in to) {
        await this.place(email, to.plan, target, issue, { ...contentOf(issue), priority: to.priority }, undefined, false, approved);
        id = to.plan;
      } else {
        const w = to as { workbench: string; priority: Priority };
        id = this.d.plans.addSingle({ issue: { id: issue.id, repo: issue.repo, number: issue.number }, workbench: w.workbench, priority: w.priority },
          approved ? contentOf(issue) : undefined).id;
      }
    } catch (e) {
      this.unplannedCache = undefined;
      throw new CommandError(`${ref} was taken out of ${this.title(from)}, but not added to its new place, so it's unplanned now: ${(e as Error).message}`, 424);
    }
    this.unplannedCache = undefined;
    this.d.audit("moved issue", ref, `from ${this.title(from)} to ${"plan" in to ? this.title(to.plan) : `standalone in ${to.workbench}`}${approved ? ", still approved" : ""}`);
    await this.refresh(from).catch(() => undefined);
    await this.refresh(id);
    return id;
  }

  // --- standalone issues -------------------------------------------------------------------

  /** A workbench a standalone issue can run in. */
  private standaloneWorkbench(name: string, repo: string): void {
    this.notPlanner(name);
    const repos = this.d.workbenchRepos(name);
    if (!repos) throw new CommandError(`no workbench named ${name}`, 404);
    if (!this.d.isHeadless(name)) throw new CommandError(`${name} isn't a headless workbench`);
    if (!repos.some((r) => r.toLowerCase() === repo.toLowerCase())) throw new CommandError(`${name} can't reach ${repo}: add it to its setup first`);
  }

  /** Run an unplanned issue on its own. Approves the text the user saw, and queues it. */
  async addStandalone(ref: IssueRef, hash: string, workbench: string, priority: Priority): Promise<string> {
    const seen = await this.unseen(ref, hash);
    this.standaloneWorkbench(workbench, seen.repo);
    const issue = await this.d.github.readIssue(seen.id, priority);
    // The approval covers what GitHub has now, which must be what the user saw.
    if (textHash(issue.title, issue.body) !== hash || issue.closed) throw new CommandError(CHANGED, 409);
    if (!issue.complete) throw new CommandError("GitHub returned only part of this issue, so it can't be approved", 409);
    const q = this.d.plans.addSingle({ issue: { id: issue.id, repo: issue.repo, number: issue.number }, workbench, priority }, contentOf(issue));
    this.unplannedCache = undefined;
    this.d.audit("added standalone issue", ref, `runs in ${workbench}, ${priority}, approved`);
    await this.refresh(q.id);
    return q.id;
  }

  /** Back to unplanned. GitHub isn't changed. */
  removeStandalone(id: string): void {
    const q = this.d.plans.single(id);
    this.d.plans.removeSingle(id);
    this.unplannedCache = undefined;
    this.d.audit("removed standalone issue", `${q.issue.repo}#${q.issue.number}`, "and its approval");
  }

  // --- unplanned --------------------------------------------------------------------------

  /** Add an issue to a plan, which approves the text the user saw. */
  async triageAdd(email: string, ref: IssueRef, id: string, hash: string, input: Omit<IssueInput, "title" | "body">): Promise<void> {
    const issue = await this.unseen(ref, hash);
    const want = clean({ ...input, title: issue.title, body: issue.body }, false);
    if (!this.d.plans.get(id).setup.grants.some((g) => g.repo.toLowerCase() === issue.repo.toLowerCase())) {
      throw new CommandError(`${issue.repo} isn't in the plan's setup`);
    }
    const data = await this.d.plans.read(id);
    checkDependencies(data.issues, want.blockedBy);
    // Agents split up an issue by adding sub-issues to it. Only issues directly
    // under the plan's parent are in the plan, so those move up. An issue from
    // anywhere else isn't taken from its parent. Checked before any change.
    const from = issue.parent?.toLowerCase();
    const move = !!from && data.issues.some((i) => key(i) === from);
    if (from && !move && from !== key(data.parent)) {
      throw new CommandError(`${ref} is a sub-issue of ${issue.parent}, which isn't in this plan. Remove it from there on GitHub first.`, 409);
    }
    // Keep the dependencies it has: the form doesn't show them, and losing one
    // could start the issue too early. They can be removed by editing it.
    const chosen = await this.ids(want.blockedBy);
    const kept = (await this.d.github.dependencies(email, issue)).filter((d) => !chosen.includes(d.databaseId));
    want.blockedBy.push(...kept.map((d) => d.ref));
    await this.place(email, id, data, issue, want, [...chosen, ...kept.map((d) => d.databaseId)], move);
    this.unplannedCache = undefined;
    this.d.audit("added issue to plan", ref, `${this.title(id)}, approved${move ? `, moved from ${issue.parent}` : ""}`);
    await this.refresh(id);
  }

  async triageDismiss(email: string, ref: IssueRef, hash: string): Promise<void> {
    const issue = await this.unseen(ref, hash);
    await this.d.github.closeNotPlanned(email, issue.repo, issue.number);
    this.unplannedCache = undefined;
    this.d.audit("closed issue as not planned", ref);
  }

  // --- helpers --------------------------------------------------------------------------

  /** The issue, still as the user saw it. `partial`: allowed if GitHub returned only part of it. */
  private async seen(id: string, ref: IssueRef, hash: string, partial = false): Promise<{ issues: PlanIssueData[]; issue: PlanIssueData }> {
    const { issues } = await this.d.plans.readQueue(id);
    const issue = issues.find((i) => i.ref === ref);
    if (!issue) throw new CommandError(`${ref.slice(0, 100)} isn't in this ${id.startsWith("si-") ? "queue" : "plan"}`, 404);
    if (!partial && !issue.complete) throw new CommandError("GitHub returned only part of this issue, so it can't be changed here", 409);
    if (contentHash(contentOf(issue)) !== hash) throw new CommandError(CHANGED, 409);
    return { issues, issue };
  }

  /** An unplanned issue, still as the user saw it and still in no plan. */
  private async unseen(ref: IssueRef, hash: string): Promise<OpenIssueData> {
    const { repo, number } = parseRef(ref);
    await this.managed(repo);
    if (this.d.plans.singles().some((q) => key(q.issue) === key({ repo, number }))) throw new CommandError(`${ref} is already a standalone issue`, 409);
    for (const p of this.d.plans.list()) {
      const data = await this.d.plans.read(p.id);
      if (key(p.parent) === key({ repo, number }) || data.issues.some((i) => key(i) === key({ repo, number }))) {
        throw new CommandError(`${ref} is already in a plan`, 409);
      }
    }
    const { issue, open } = await this.d.github.issue(repo, number);
    if (!open) throw new CommandError("the issue is closed", 409);
    if (textHash(issue.title, issue.body) !== hash) throw new CommandError(CHANGED, 409);
    return issue;
  }

  notPlanner(name: string): void {
    if (this.d.isPlanner(name)) throw new CommandError(`${name} is the planner workbench; a plan can't use it`, 409);
  }

  private async managed(repo: string): Promise<void> {
    if (!(await this.d.repos()).some((r) => r.toLowerCase() === repo.toLowerCase())) {
      throw new CommandError(`${repo} is not a managed repository`, 403);
    }
  }

  private async ids(refs: IssueRef[]): Promise<number[]> {
    return Promise.all(refs.map(async (r) => {
      const { repo, number } = parseRef(r);
      return (await this.d.github.issue(repo, number)).issue.databaseId;
    }));
  }

  private title(id: string): string {
    if (id.startsWith("si-")) {
      const q = this.d.plans.singles().find((x) => x.id === id);
      return q ? `${q.issue.repo}#${q.issue.number}` : id;
    }
    return this.d.plans.cached(id)?.data?.parent.title ?? id;
  }

  /** After a change. If it fails, the UI shows the read error. */
  private async refresh(id: string): Promise<void> {
    if (!this.d.plans.queues().some((q) => q.id === id)) return;
    await this.d.plans.readQueue(id).catch(() => undefined);
  }
}

const key = (i: { repo: string; number: number }) => `${i.repo}#${i.number}`.toLowerCase();

function find(data: PlanData, ref: IssueRef): PlanIssueData {
  const issue = data.issues.find((i) => i.ref === ref);
  if (!issue) throw new CommandError(`${ref.slice(0, 100)} isn't in this plan`, 404);
  return issue;
}

/** `trim` is off for text from GitHub: the approval must match it exactly. */
function clean(i: IssueInput, trim = true): Content & { priority: Priority } {
  const title = trim ? i.title.trim() : i.title;
  if (!title.trim()) throw new CommandError("give the issue a title");
  return { title, body: i.body, blockedBy: [...new Set(i.blockedBy)], priority: i.priority };
}

/** New dependencies must be issues in the plan. GitHub refuses loops. */
function checkDependencies(issues: PlanIssueData[], refs: IssueRef[], issue?: PlanIssueData): void {
  const known = new Set([...issues.map((i) => i.ref), ...(issue?.blockedBy ?? []).map((d) => d.ref)]);
  const bad = refs.find((r) => !known.has(r) || r === issue?.ref);
  if (bad) throw new CommandError(`${bad.slice(0, 100)} can't be a dependency: pick another issue in this plan`);
}
