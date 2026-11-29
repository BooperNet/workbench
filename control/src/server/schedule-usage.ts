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
  /** Share of each window kept for the user, in percent. */
  reservePct: Record<WindowName, number>;
  /** Output tokens that use 1% of each window. Lower is more careful. */
  tokensPerPct: Record<WindowName, number>;
}

export const DEFAULT_QUOTA: QuotaSettings = {
  reservePct: { five_hour: 30, seven_day: 20 },
  // Deliberately low. Recorded runs of 1,600 to 5,200 tokens moved the 5-hour
  // reading by about 1%, rounded, including any other use at the time.
  tokensPerPct: { five_hour: 2_000, seven_day: 10_000 },
};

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

/**
 * How far over their estimates recent runs went (median, never below 1), so
 * low estimates count for more. Runs under their estimate don't earn extra.
 */
export function overrunFactor(history: { estimate: number; actual: number }[]): number {
  const ratios = history.filter((h) => h.estimate > 0 && h.actual > 0).slice(-10).map((h) => h.actual / h.estimate).sort((a, b) => a - b);
  if (ratios.length < 3) return 1;
  const mid = Math.floor(ratios.length / 2);
  return Math.max(1, ratios.length % 2 ? ratios[mid]! : (ratios[mid - 1]! + ratios[mid]!) / 2);
}

/** Percent of a window that an estimate is expected to use. */
export function quotaNeed(estimate: number, factor: number, tokensPerPct: number): number {
  return (estimate * factor) / tokensPerPct;
}

/**
 * Why a run with this estimate can't start however empty the windows are, or
 * undefined. Such an issue must not hold up the ones behind it.
 */
export function neverFits(estimate: number, s: QuotaSettings, factor: number): string | undefined {
  for (const name of WINDOWS) {
    const need = quotaNeed(estimate, factor, s.tokensPerPct[name]);
    const most = 100 - s.reservePct[name];
    if (need > most) {
      return `It needs about ${Math.ceil(need)}% of the ${name === "five_hour" ? "5-hour" : "weekly"} window, more than the ${most}% above your reserve. Split it or change the usage settings.`;
    }
  }
  return undefined;
}

export interface QuotaResult {
  ok: boolean;
  why?: string;
  /** When it's worth checking again, if usage is what's in the way. */
  retryAt?: number;
}

/** Whether a run with this estimate fits above the reserve in both windows. */
export function quotaCheck(r: Reading | undefined, estimate: number, s: QuotaSettings, factor: number, now: number): QuotaResult {
  const problem = readingProblem(r, now);
  if (problem === "limited") return { ok: false, why: "Claude's usage limit is reached.", retryAt: nextReset(r!, now) };
  if (problem) return { ok: false, why: `The usage reading is ${problem}.` };
  if (!(estimate > 0) || !Number.isFinite(estimate) || !(factor >= 1)) return { ok: false, why: "It has no usable estimate." };
  const tight: { why: string; resetsAt: number }[] = [];
  for (const name of WINDOWS) {
    const perPct = s.tokensPerPct[name];
    const reserve = s.reservePct[name];
    if (!(perPct > 0) || !(reserve >= 0 && reserve <= 100)) return { ok: false, why: "The usage settings aren't valid." };
    const w = r!.windows[name];
    const need = quotaNeed(estimate, factor, perPct);
    const free = 100 - reserve - w.used * 100;
    if (need > free) {
      const label = name === "five_hour" ? "5-hour" : "weekly";
      tight.push({
        resetsAt: Date.parse(w.resetsAt),
        why: `It needs about ${Math.ceil(need)}% of the ${label} window, and ${Math.max(0, Math.floor(free))}% is free above your reserve.`,
      });
    }
  }
  if (!tight.length) return { ok: true };
  const never = neverFits(estimate, s, factor);
  if (never) return { ok: false, why: never };
  // Every window that's too full has to reset first.
  const last = tight.reduce((a, b) => (b.resetsAt > a.resetsAt ? b : a));
  return { ok: false, why: last.why, retryAt: last.resetsAt };
}

function nextReset(r: Reading, now: number): number {
  const limited = WINDOWS.filter((n) => !ALLOWED.has(r.windows[n].status)).map((n) => Date.parse(r.windows[n].resetsAt));
  const times = limited.length ? [Math.max(...limited)] : WINDOWS.map((n) => Date.parse(r.windows[n].resetsAt));
  return Math.min(...times.filter((t) => t > now));
}
