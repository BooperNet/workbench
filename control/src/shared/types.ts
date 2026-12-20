// Shapes the control plane API will serve. The UI mockup runs on mock data
// with these types, so the Phase 3 server has a contract to implement.

export type Iso = string; // ISO 8601 timestamp

export type WorkbenchMode = "headless" | "interactive";
export type GithubAuth = "app" | "pat" | "none";
export type WorkbenchState = "starting" | "idle" | "running" | "blocked" | "stopped" | "error";

export type Access = "none" | "read" | "write";

/** GitHub App permission scopes a workbench can be granted per repo. */
export const SCOPES = ["contents", "pullRequests", "issues", "actions", "checks"] as const;
export type Scope = (typeof SCOPES)[number];

/**
 * Per-repo permissions. The gateway mints one installation token per
 * distinct permission set and picks it by the repo a request targets.
 */
export interface RepoGrant {
  repo: string; // "owner/name"
  contents: Access;
  pullRequests: Access;
  issues: Access;
  actions: Access;
  checks: Access;
}

/**
 * A stored credential. The value lives only in the control plane's secret
 * store and is never shown again after it is entered.
 *
 * - injected: the workbench env var holds a placeholder; the gateway swaps
 *   it for the real value in the given header, only on `hosts`.
 * - exposed: the env var holds the real value (for clients the gateway can't
 *   inject into, e.g. database URLs). Readable by the agent.
 */
export interface Credential {
  name: string; // "cloudflare-api"
  description: string;
  envVar: string; // default variable name
  delivery: "injected" | "exposed";
  hosts: string[];
  /** Header the gateway writes, `{}` is the value. Injected only. */
  header?: string;
  /** What the credential itself can do (set where it was created). */
  scope: string;
  created: Iso;
  rotated?: Iso;
  lastUsed?: Iso;
  usedBy: string[];
}

/** A credential attached to a workbench. */
export interface CredentialBinding {
  name: string;
  envVar: string; // may differ from the credential's default
  addedBy: "user" | "request" | "plan";
  requestId?: string;
  expires?: Iso;
  /** Set when the access ends with this run. */
  untilRun?: string;
}

/** Access approved through a request, on top of a workbench's setup. */
export interface Addition {
  requestId: string;
  kind: RequestKind;
  /** The host, "NAME (credential)", "owner/name (permission)", or "NAME=value". */
  what: string;
  expires?: Iso;
  untilRun?: string;
}

/** Push notifications. The topic is a secret: whoever has it can read them. */
export interface NotifyInfo {
  enabled: boolean;
  server: string;
  topic?: string;
  error?: string;
}

/** A plain, non-secret environment variable. Readable by the agent. */
export interface EnvVariable {
  name: string;
  value: string;
}

/** What a workbench is created with; plans can recommend one. */
export interface WorkbenchSpec {
  grants: RepoGrant[];
  hosts: string[]; // extra hosts beyond the shared base
  /** Credential bindings (env var name per credential). */
  credentials: { name: string; envVar: string }[];
  /** Non-secret variables. Left out: none, or unchanged when editing. */
  variables?: EnvVariable[];
  logOnly?: boolean;
}

export interface ManagedRepo {
  repo: string;
  private: boolean;
  description: string;
  /** Set when the repo can't be given to workbenches, with the reason. */
  excluded?: string;
}

/**
 * A network rule. Base rules apply to every workbench; library rules are
 * hosts a workbench can opt into (and that the create form offers).
 * Which workbenches use a library rule is derived from their allowlists.
 */
export interface NetworkRule {
  host: string; // "example.com" or "*.example.com"
  tier: "base" | "library";
  note?: string;
  source: "default" | "approved request" | "added by you" | "plan";
  created: Iso;
  lastUsed?: Iso;
}

export interface Workbench {
  name: string;
  mode: WorkbenchMode;
  /** A planner only reads, and its runs end in plan proposals. A job workbench
   * only reads, and runs one of the control plane's jobs. */
  role?: "coder" | "planner" | "job";
  state: WorkbenchState;
  /** Linked plan (setup comes from it), or undefined for a standalone workbench. */
  plan?: string;
  repos: string[]; // "owner/name", same order as grants
  grants: RepoGrant[];
  credentials: CredentialBinding[];
  /** The setup's plain variables (approved ones are in `additions`). */
  variables?: EnvVariable[];
  github: GithubAuth;
  /** Extra hosts on top of the shared base allowlist. */
  allow: AllowEntry[];
  /**
   * Approved requests in force. Hosts and credentials also show up in
   * `allow` and `credentials` (addedBy "request"); `grants` is the setup only.
   */
  additions?: Addition[];
  logOnly: boolean;
  /**
   * Its web server shown at `url` behind Access, from its setting (`addedBy`
   * "user") or an approved request. Shown while the workbench runs.
   */
  preview?: Preview;
  /** The model its runs use, or undefined for Claude Code's default. */
  model?: string;
  gateway: "running" | "stopped" | "missing";
  memoryMb: number;
  created: Iso;
  /** rc mode: whether a claude.ai login exists in the home volume. */
  loggedIn?: boolean;
  currentRunId?: string;
}

export interface Preview {
  port: number;
  url: string;
  addedBy: "user" | "request";
  requestId?: string;
  expires?: Iso;
  untilRun?: string;
}

/** Ports a preview can show (an unprivileged process can listen on them). */
export const PREVIEW_PORT_MIN = 1024;
export const PREVIEW_PORT_MAX = 65535;

export interface AllowEntry {
  host: string; // "example.com" or "*.example.com"
  addedBy: "user" | "request";
  requestId?: string;
  expires?: Iso;
  untilRun?: string;
}

export type RunStatus = "queued" | "running" | "pr-opened" | "blocked" | "failed" | "done" | "stopped";

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface Run {
  id: string;
  workbench: string;
  repo: string;
  /** The issue it works on; absent for a run started from a prompt only. */
  issue?: number;
  /** Issue title, or the prompt's first line. */
  issueTitle: string;
  /** Your instructions, if the run was started with a prompt. */
  prompt?: string;
  kind: "issue" | "prompt" | "resume" | "plan" | "job";
  /**
   * Rounds of the run: the first, plus one per resume. A resumed run stays
   * one run; its status, outcome and session are the latest round's, its
   * turns and usage the total.
   */
  rounds?: number;
  resumes?: string;
  status: RunStatus;
  startedBy: "user" | "scheduler";
  started: Iso;
  finished?: Iso;
  sessionId?: string;
  model?: string;
  turns?: number;
  usage?: Usage;
  pr?: string; // the latest PR
  prs: string[]; // every round's PR, oldest first
  detail?: string; // BLOCKED / FAILED text
  planId?: string;
}

export type RunEvent =
  | { t: Iso; type: "workbench"; msg: string }
  | { t: Iso; type: "text"; text: string }
  | { t: Iso; type: "tool"; name: string; arg: string }
  | { t: Iso; type: "tool_result"; ok: boolean; summary: string }
  | { t: Iso; type: "status"; state: string; summary: string }
  | { t: Iso; type: "gateway"; action: "deny" | "inject"; host: string; path?: string; why?: string }
  | { t: Iso; type: "result"; status: RunStatus; text: string };

// --- Agent requests ---------------------------------------------------------

export type RequestKind = "egress" | "secret" | "repo" | "variable" | "question" | "preview";
/** A question is "answered", or "denied" when dismissed without an answer. */
export type RequestState = "pending" | "approved" | "answered" | "denied" | "expired";

interface RequestBase {
  id: string;
  workbench: string;
  runId?: string;
  created: Iso;
  state: RequestState;
  /** Written by the agent. Code in a repo can influence it: show as untrusted. */
  reason: string;
  decidedAt?: Iso;
  decision?: Decision;
}

export interface EgressRequest extends RequestBase {
  kind: "egress";
  domain: string;
}

export interface SecretRequest extends RequestBase {
  kind: "secret";
  name: string;
  scope: string;
  hosts: string[];
}

export interface RepoRequest extends RequestBase {
  kind: "repo";
  repo: string;
  permission: "read" | "write";
}

/** A non-secret variable. The user gives the value; the suggestion is untrusted. */
export interface VariableRequest extends RequestBase {
  kind: "variable";
  name: string;
  suggested?: string;
}

/**
 * A question with ready-made answers, all written by the agent (untrusted).
 * `reason` is its optional context. An answer never gives access.
 */
export interface QuestionRequest extends RequestBase {
  kind: "question";
  question: string;
  options: string[];
}

/** Show a port of the workbench in the user's browser, at its preview URL. */
export interface PreviewRequest extends RequestBase {
  kind: "preview";
  port: number;
}

export type AgentRequest = EgressRequest | SecretRequest | RepoRequest | VariableRequest | QuestionRequest | PreviewRequest;

export type Expiry = "run" | "1h" | "24h" | "7d" | "never";

export interface Decision {
  approve: boolean;
  /** Narrowed value, if approved with changes (host or permission). */
  narrowed?: string;
  /** Not for questions. */
  expiry?: Expiry;
  /** The value, for an approved variable. */
  value?: string;
  /** For a question: an option's index, or your own answer. Once decided, `answer` is the text. */
  option?: number;
  answer?: string;
  note?: string;
}

// --- GitHub -----------------------------------------------------------------

export type CheckState = "success" | "failure" | "pending" | "none";

export interface PullRequest {
  repo: string;
  number: number;
  title: string;
  branch: string;
  author: string; // the App's bot login
  workbench?: string;
  runId?: string;
  created: Iso;
  checks: CheckState;
  checkSummary: string;
  additions: number;
  deletions: number;
  files: number;
  /** For the commit in `head`: a review of an older commit doesn't count. */
  reviewState: "review-needed" | "approved" | "changes-requested" | "merged";
  /** The last review was of an older commit (`commit`): there are new commits since. */
  reviewedEarlier?: { state: "approved" | "changes-requested"; commit: string };
  closesIssue?: number;
  /** The commit that the checks and counts above are for. */
  head: string;
  /** The branch it would be merged into, and that branch's commit. */
  base: string;
  baseSha: string;
  /** Set if the merge bot handles it. */
  automerge?: { why?: string; needsUser: boolean };
}

export interface Deployment {
  id: number;
  repo: string;
  environment: string;
  ref: string;
  sha: string;
  workflow: string;
  requested: Iso;
  state: "waiting" | "approved" | "rejected";
}

// --- Plans and usage --------------------------------------------------------

/** "owner/name#number". Numbers alone can clash, because a plan can span repos. */
export type IssueRef = string;

/**
 * review: its run ended, and the PR or issue is yours to merge or close.
 * closed: closed in a way that doesn't count as done.
 */
export type PlanIssueState = "done" | "closed" | "running" | "ready" | "waiting" | "unapproved" | "review" | "deferred" | "blocked" | "failed";

/**
 * The parts of an issue that define the work. Snapshotted on approval.
 * Title and body are GitHub's own (Markdown body, nothing parsed out of it);
 * dependencies are GitHub "blocked by" links.
 */
export interface IssueContent {
  title: string;
  body: string; // GitHub Markdown, as is
  blockedBy: IssueRef[];
}

/** Who did something to an issue. Agents are identified by the gateway. */
export interface IssueActor {
  by: string; // "you", "agent:<workbench>", "github:<login>"
  at: Iso;
  runId?: string;
}

/**
 * A plan issue. The content fields are the current GitHub version (anyone,
 * including agents, can edit it). `approved` is the control plane's copy of
 * the last version the user approved; scheduled runs use that, not the
 * current text.
 */
export interface PlanIssue extends IssueContent {
  ref: IssueRef;
  /** Why it's in this state (live only). */
  why?: string;
  /** Worked out by the server (live only). */
  approval?: "draft" | "approved" | "changed";
  /** Identifies this version; sent back when approving or editing (live only). */
  hash?: string;
  repo: string;
  number: number;
  state: PlanIssueState;
  priority: "P0" | "P1" | "P2";
  actual?: number;
  runId?: string;
  /** How its last run ended, while it is in review: with a PR, or done without one. */
  result?: "pr" | "done";
  pr?: string;
  origin: IssueActor;
  lastEdit?: IssueActor;
  approved?: { content: IssueContent; by: "you"; at: Iso };
  /**
   * Issue-level additions to the plan's setup (e.g. one extra host). Stored
   * in the control plane, never read from the issue: agents can edit issues.
   */
  recommended?: Partial<WorkbenchSpec>;
}

/** An open issue that isn't in a plan yet (created by an agent or on GitHub). */
export interface UnplannedIssue {
  repo: string;
  number: number;
  title: string;
  body: string;
  origin: IssueActor;
  labels: string[];
  hash?: string;
}

/** An issue outside any plan, queued to run in a headless workbench you picked. */
export interface StandaloneIssue {
  /** "si-…". Used where a plan's ID goes, e.g. in issue links. */
  id: string;
  repo: string;
  number: number;
  workbench: string;
  priority: "P0" | "P1" | "P2";
  scheduler: "running" | "paused";
  note?: string;
  /** GitHub couldn't be read (live only). */
  error?: string;
  /** Missing until it has been read from GitHub. */
  issue?: PlanIssue;
}

/**
 * A plan mirrors GitHub: a parent issue (its Markdown body describes the
 * plan) whose sub-issues are the plan's issues, plus a GitHub Project that
 * holds priority and order. The setup is control-plane data.
 */
export interface Plan {
  id: string;
  title: string;
  body: string; // the parent issue's Markdown
  parent: { repo: string; number: number };
  project: string; // GitHub Project name
  /** The linked headless workbench the scheduler runs in ("" if none). */
  workbench: string;
  /**
   * Recommended workbench for this plan's issues. Stored in the control
   * plane (security-relevant, so not in the issue, which agents can edit).
   * Defaults in the create form; overridable.
   */
  recommended?: WorkbenchSpec;
  scheduler: "running" | "paused";
  issues: PlanIssue[];
  note?: string;
  /** GitHub couldn't be read: the issues are old or missing (live only). */
  error?: string;
  /** Identifies the title and description (live only). */
  hash?: string;
  projectUrl?: string;
}

export interface ProjectInfo { id: string; number: number; title: string; url: string }

export interface UsageSettings {
  /** No new scheduled run starts once a window is this full. */
  reservePct: { five_hour: number; seven_day: number };
  /** Scheduled runs going at once. Interactive sessions don't count. */
  maxRuns: number;
}

export interface UsageWindow {
  label: string; // "5-hour window", "Weekly"
  usedPct: number;
  resetsAt: Iso;
  /** Share kept free for interactive work. */
  reservePct: number;
}

export interface UsageReading {
  /** unknown: no usable reading, so nothing scheduled starts. */
  source: "reported" | "unknown";
  updated: Iso;
  windows: UsageWindow[];
  /** Runs in plans and standalone issues starting or going now. */
  running: number;
  /** What the scheduler is waiting for (live only). */
  holding?: string;
  settings: UsageSettings;
}

// --- Services -----------------------------------------------------------------

export type ServiceAction = "stop" | "start" | "restart";

export interface ServiceContainer {
  name: string;
  state: string; // Podman's: running, exited, created, paused …
  status: string; // "Up 2 days (healthy)"
  health?: "healthy" | "unhealthy" | "starting";
  image: string;
}

export interface ServiceRequest {
  id: string;
  app: string;
  commit?: string;
  at: Iso;
  /** Still in the deployer's inbox. */
  queued: boolean;
  /** No answer yet, and one may still come. */
  pending: boolean;
  result?: { ok: boolean; message: string; pr?: string; at: Iso };
}

export interface ServiceRelease {
  /** What the deployer recorded as live. asRecorded: a running container has that image. */
  live?: { commit: string; since: Iso; asRecorded: boolean };
  /** The commit in release.json on deploy's main. */
  approved?: string;
  /** The deployer's error for a failed release (may quote build output). */
  failed?: string;
  /** Waiting for a run to end before deploying. */
  waiting: boolean;
  /** Open release PRs by the release bot. */
  prs: { number: number; url: string; title: string }[];
  /** What main has beyond the live release. Messages are agent-written. */
  main?: { ahead: number; behind: number; head?: string; recent: { sha: string; message: string; date?: Iso }[] };
  mainError?: string;
  request?: ServiceRequest;
}

export interface ServiceView {
  /** The Compose project. */
  id: string;
  name: string;
  /** release: deployed from BooperNet/deploy. stack: any other Compose project. */
  kind: "release" | "stack";
  state: "live" | "starting" | "unhealthy" | "partial" | "stopped" | "missing";
  /** The control plane itself: no buttons. */
  self: boolean;
  /** The Cloudflare Tunnel: restart only. */
  tunnel: boolean;
  actions: ServiceAction[];
  workdir?: string;
  containers: ServiceContainer[];
  release?: ServiceRelease;
}

export interface ServicesView {
  services: ServiceView[];
  deploy?: { at: Iso; paused: boolean; checked?: Iso };
  errors: string[];
}

// --- Logs ---------------------------------------------------------------------

export interface EgressEntry {
  ts: Iso;
  workbench: string;
  action: "passthrough" | "intercept" | "inject" | "allow" | "deny";
  method?: string;
  host: string;
  path?: string;
  why?: string;
  secret?: string;
}

export interface AuditEntry {
  ts: Iso;
  actor: string; // "you", "scheduler", "agent:<wb>", "gateway:<wb>"
  action: string;
  target: string;
  detail?: string;
}

/** Models offered in the UI. Any ID or alias `claude --model` takes also works. */
export const MODELS: { id: string; label: string }[] = [
  { id: "claude-fable-5-2", label: "Fable 5.2" },
  { id: "claude-opus-5-5", label: "Opus 5.5" },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  { id: "claude-haiku-5-5", label: "Haiku 5.5" },
];
export const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,79}$/;

// --- The autonomous lab --------------------------------------------------------
// Copied out of the lab VM by `bin/lab sync` on the Mac. Everything here
// except the lab's own state was written or caused by the lab's agents.

export interface LabRun {
  name: string;
  state: "running" | "finished";
  started?: Iso;
  /** The model it ran on (alias or ID), and its tier if it had one. */
  model?: string;
  tier?: string;
  /** The issue it was started on (a hand-off or `bin/lab run --issue`). */
  issue?: string;
  /** From the run's last result line (agent text). */
  summary?: { result?: string; ok?: boolean; durationMs?: number; turns?: number;
    /** Stopped by the lab's usage ceiling. */
    quota?: boolean };
}

export interface LabWallHit { ts: Iso; host: string; path?: string; why?: string; reason?: string; method?: string }

export interface LabService { name: string; image: string; state: string; status: string; url?: string }

/** A reference file in the lab's library (`bin/lab library`): the user's, not the agents'. */
export interface LabLibraryFile { name: string; title?: string; license: string; open: boolean; bytes: number }

/** Text from the library's non-open files that `bin/lab scan` found in the lab's org. */
export interface LabLeak {
  where: string; repo: string; ref: string; path?: string; matches: number; url: string; found?: Iso;
}

/** Something the lab asks of the user: a label on an open issue (lab/run-prompt.md). */
export interface LabAsk {
  kind: "weekend-summary" | "user-blocker" | "user-test";
  repo: string; number: number; title: string; updated?: Iso; url: string;
}

export interface LabActivity {
  kind: "pr" | "issue"; repo: string; number: number; title: string;
  state: string; merged: boolean; user?: string; updated: Iso; url: string;
}

export interface LabLimits {
  /** The lab's share of the weekly window, paced over its active hours. */
  weeklyShare?: number;
  /** The gateway stops the lab at these (anyone's use counts). */
  fiveHour: number; sevenDay: number;
  /** The 5-hour limit during the night hours, if there are any. */
  nightFiveHour?: number; nightHours?: string;
}

export interface LabRequest {
  id: string; action: "start" | "stop" | "limits"; at: Iso; pending: boolean;
  result?: { ok: boolean; message: string; at: Iso };
}

export interface LabView {
  /** When `bin/lab sync` last ran; stale if that's a few minutes ago. */
  synced?: Iso;
  stale: boolean;
  vm: string;
  state: "running" | "stopped" | "locked" | "ceiling" | "pace" | "idle" | "off-hours" | "vm-down" | "unknown";
  gateway?: string;
  maxRuns?: number;
  /** The gateway's limits right now (the night's, at night). */
  ceiling?: { five_hour: number; seven_day: number };
  /** The usage limits you set (fractions); `bin/lab limits` or the Lab tab. */
  limits?: LabLimits;
  /** When the window holding the lab back resets, if it's at its limit. */
  ceilingUntil?: Iso;
  night?: boolean;
  /** The lab's own use this week against its paced share. */
  pace?: { active: boolean; share?: number; used: number; allowed?: number; weekResets?: Iso };
  usage?: { ts?: Iso; readable?: boolean; five_hour?: number; seven_day?: number };
  runs: LabRun[];
  walls: LabWallHit[];
  services: LabService[];
  library: LabLibraryFile[];
  /** The models runs may use: the default, and the tiers the lab picks from. */
  models?: { default?: string; tiers: Record<string, string> };
  /** The work the last run handed to the next one. */
  next?: { tier: string; issue: string; from?: string };
  /** The leak scanner on the Mac; absent until it has run. */
  leaks?: { enabled: boolean; last?: Iso; hits: LabLeak[] };
  org?: string;
  activity: LabActivity[];
  asks: LabAsk[];
  repos: { name: string; updated?: Iso; url: string }[];
  requests: LabRequest[];
  errors: string[];
}
