// The scheduler's usage rules. Pure, and also used by the page, so both agree.

export const WINDOWS = ["five_hour", "seven_day"] as const;
export type WindowName = (typeof WINDOWS)[number];

/** usage.json, written by wb. `at` is the earliest the reading can be from. */
export interface Reading {
  at: string;
  status: string;
  windows: Record<WindowName, { used: number; resetsAt: string; status: string }>;
}

export interface QuotaSettings {
  /** Share of each window kept for the user, in percent. No new run starts once usage is in it. */
  reservePct: Record<WindowName, number>;
  /** Scheduled runs in progress at once, across plans and standalone issues. Interactive sessions don't count. */
  maxRuns: number;
}

export const MAX_RUNS_LIMIT = 10;

export const DEFAULT_QUOTA: QuotaSettings = {
  reservePct: { five_hour: 30, seven_day: 20 },
  maxRuns: 2,
};

/** Settings saved before estimates were removed have tokensPerPct and no maxRuns. */
export function normalQuota(q: Partial<QuotaSettings> | undefined): QuotaSettings {
  const r = q?.reservePct;
  const max = q?.maxRuns;
  return {
    reservePct: {
      five_hour: typeof r?.five_hour === "number" ? r.five_hour : DEFAULT_QUOTA.reservePct.five_hour,
      seven_day: typeof r?.seven_day === "number" ? r.seven_day : DEFAULT_QUOTA.reservePct.seven_day,
    },
    maxRuns: Number.isInteger(max) && max! >= 1 && max! <= MAX_RUNS_LIMIT ? max! : DEFAULT_QUOTA.maxRuns,
  };
}

export const MAX_READING_AGE_MS = 10 * 60_000;
const CLOCK_SKEW_MS = 60_000;
const ALLOWED = new Set(["allowed", "allowed_warning"]);

/** Why a reading can't be used now, or undefined if it can. */
export function readingProblem(r: Reading | undefined, now: number): "missing" | "outdated" | "limited" | undefined {
  if (!r?.windows) return "missing";
  const at = Date.parse(r.at);
  if (!Number.isFinite(at) || at > now + CLOCK_SKEW_MS) return "missing";
  for (const name of WINDOWS) {
    const w = r.windows[name];
    if (!w || !Number.isFinite(w.used) || w.used < 0 || !Number.isFinite(Date.parse(w.resetsAt))) return "missing";
  }
  // Once any window has reset, its percentage is out of date.
  if (now - at > MAX_READING_AGE_MS || WINDOWS.some((n) => Date.parse(r.windows[n].resetsAt) <= now)) return "outdated";
  if (!ALLOWED.has(r.status) || WINDOWS.some((n) => !ALLOWED.has(r.windows[n].status))) return "limited";
  return undefined;
}

export interface QuotaResult {
  ok: boolean;
  why?: string;
  /** When it's worth checking again, if usage is what's in the way. */
  retryAt?: number;
}

const LABEL: Record<WindowName, string> = { five_hour: "5-hour", seven_day: "weekly" };

/**
 * Whether a new run may start: every window is below its reserve. A run that
 * is already going may use some of the reserve; only new starts wait.
 */
export function quotaCheck(r: Reading | undefined, s: QuotaSettings, now: number): QuotaResult {
  const problem = readingProblem(r, now);
  if (problem === "limited") return { ok: false, why: "Claude's usage limit is reached.", retryAt: nextReset(r!, now) };
  if (problem) return { ok: false, why: `The usage reading is ${problem}.` };
  const full: { why: string; resetsAt: number }[] = [];
  for (const name of WINDOWS) {
    const reserve = s.reservePct[name];
    if (!(reserve >= 0 && reserve <= 100)) return { ok: false, why: "The usage settings aren't valid." };
    const used = r!.windows[name].used * 100;
    if (used >= 100 - reserve) {
      full.push({
        resetsAt: Date.parse(r!.windows[name].resetsAt),
        why: `The ${LABEL[name]} window is ${Math.floor(used)}% used, into the ${reserve}% kept for you.`,
      });
    }
  }
  if (!full.length) return { ok: true };
  // Every window that's too full has to reset first.
  const last = full.reduce((a, b) => (b.resetsAt > a.resetsAt ? b : a));
  return { ok: false, why: last.why, retryAt: last.resetsAt };
}

function nextReset(r: Reading, now: number): number {
  const limited = WINDOWS.filter((n) => !ALLOWED.has(r.windows[n].status)).map((n) => Date.parse(r.windows[n].resetsAt));
  const times = limited.length ? [Math.max(...limited)] : WINDOWS.map((n) => Date.parse(r.windows[n].resetsAt));
  return Math.min(...times.filter((t) => t > now));
}
