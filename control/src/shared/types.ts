// Shapes the control plane API will serve. The UI mockup runs on mock data
// with these types, so the Phase 3 server has a contract to implement.

export type Iso = string; // ISO 8601 timestamp

export type WorkbenchMode = "run" | "rc";
export type GithubAuth = "app" | "pat" | "none";
export type WorkbenchState = "starting" | "idle" | "running" | "blocked" | "stopped" | "error";

export interface Workbench {
  name: string;
  mode: WorkbenchMode;
  state: WorkbenchState;
  repos: string[]; // "owner/name"
  github: GithubAuth;
  /** Extra hosts on top of the shared base allowlist. */
  allow: AllowEntry[];
  logOnly: boolean;
  gateway: "running" | "stopped" | "missing";
  memoryMb: number;
  created: Iso;
  /** rc mode: whether a claude.ai login exists in the home volume. */
  loggedIn?: boolean;
  currentRunId?: string;
}

export interface AllowEntry {
  host: string; // "example.com" or "*.example.com"
  addedBy: "user" | "request";
  requestId?: string;
  expires?: Iso;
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
  issue: number;
  issueTitle: string;
  kind: "issue" | "resume";
  resumes?: string;
  status: RunStatus;
  startedBy: "user" | "scheduler";
  started: Iso;
  finished?: Iso;
  sessionId?: string;
  model?: string;
  turns?: number;
  usage?: Usage;
  /** Plan estimate for this issue, in output-token-equivalents. */
  estimate?: number;
  pr?: string;
  detail?: string; // BLOCKED / FAILED text
  planId?: string;
}

export type RunEvent =
  | { t: Iso; type: "workbench"; msg: string }
  | { t: Iso; type: "text"; text: string }
  | { t: Iso; type: "tool"; name: string; arg: string }
  | { t: Iso; type: "tool_result"; ok: boolean; summary: string }
  | { t: Iso; type: "gateway"; action: "deny" | "inject"; host: string; path?: string; why?: string }
  | { t: Iso; type: "result"; status: RunStatus; text: string };

// --- Agent requests ---------------------------------------------------------

export type RequestKind = "egress" | "secret" | "repo";
export type RequestState = "pending" | "approved" | "denied" | "expired";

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

export type AgentRequest = EgressRequest | SecretRequest | RepoRequest;

export type Expiry = "run" | "1h" | "24h" | "7d" | "never";

export interface Decision {
  approve: boolean;
  /** Narrowed value, if approved with changes (host, scope or permission). */
  narrowed?: string;
  expiry?: Expiry;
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
  reviewState: "review-needed" | "approved" | "changes-requested" | "merged";
  closesIssue?: number;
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

export type PlanIssueState = "done" | "running" | "ready" | "waiting" | "deferred" | "blocked" | "failed";

export interface PlanIssue {
  repo: string;
  number: number;
  title: string;
  state: PlanIssueState;
  blockedBy: number[]; // issue numbers in the same plan
  priority: "P0" | "P1" | "P2";
  estimate: number; // output-token-equivalents
  actual?: number;
  acceptance: string[];
  runId?: string;
  pr?: string;
}

export interface Plan {
  id: string;
  title: string;
  project: string; // GitHub Project name
  workbench: string;
  scheduler: "running" | "paused";
  issues: PlanIssue[];
  note?: string;
}

export interface UsageWindow {
  label: string; // "5-hour window", "Weekly"
  usedPct: number;
  resetsAt: Iso;
  /** Share kept free for interactive work. */
  reservePct: number;
  /** Next scheduled issue's estimate as a share of the window. */
  nextEstimatePct: number;
}

export interface UsageReading {
  source: "reported" | "estimated";
  updated: Iso;
  windows: UsageWindow[];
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
