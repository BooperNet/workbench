import { PREVIEW_PORT_MAX, PREVIEW_PORT_MIN } from "../shared/types";
export function relTime(iso: string, now = Date.now()): string {
  const s = Math.round((now - new Date(iso).getTime()) / 1000);
  const future = s < 0;
  const a = Math.abs(s);
  const v = a < 45 ? "just now"
    : a < 3600 ? `${Math.round(a / 60)} min`
    : a < 86_400 ? `${Math.round(a / 3600)} h`
    : `${Math.round(a / 86_400)} d`;
  if (v === "just now") return v;
  return future ? `in ${v}` : `${v} ago`;
}

export function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
}

export function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

export function shortRepo(repo: string): string {
  return repo.split("/")[1] ?? repo;
}

export function duration(startIso: string, endIso?: string, now = Date.now()): string {
  const ms = (endIso ? new Date(endIso).getTime() : now) - new Date(startIso).getTime();
  const m = Math.floor(ms / 60_000);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** Valid allowlist entry: host name or *.domain, lower-case. */
export function validHost(h: string): boolean {
  return /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(h);
}

/** Hosts an approver may narrow a requested domain to. */
export function narrowings(domain: string): string[] {
  if (!domain.startsWith("*.")) return [domain];
  const base = domain.slice(2);
  return [domain, `www.${base}`];
}

/**
 * host is the pattern itself or covered by it (narrowing only, never widening).
 * As in the gateway, *.example.com doesn't cover example.com itself.
 */
export function withinPattern(host: string, pattern: string): boolean {
  if (host === pattern) return true;
  if (!pattern.startsWith("*.")) return false;
  const suffix = pattern.slice(1);
  if (host.startsWith("*.")) return host.slice(1).endsWith(suffix);
  return host.endsWith(suffix) && host.length > suffix.length;
}

/** "hello#4" for "BooperNet/hello#4". */
export const shortRef = (ref: string): string => ref.slice(ref.indexOf("/") + 1);

/** The issue's page on GitHub. Repo names are checked where they come from (OWNER/NAME). */
export const githubIssue = (repo: string, number: number): string =>
  `https://github.com/${repo.split("/").map(encodeURIComponent).join("/")}/issues/${number}`;

// Control, format, private-use and unassigned characters and lone surrogates,
// plus other characters that show up as nothing or as plain space. Tabs, line
// breaks and the joiner used in emoji are fine.
const INVISIBLE = /(?![\t\n\r\u200d])[\p{C}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2028\u2029\u2800\u3164\uffa0\ufe00-\ufe0e\u{e0100}-\u{e01ef}]/gu;

/** How many characters can't be seen. */
export function hiddenCount(text: string): number {
  return text.match(INVISIBLE)?.length ?? 0;
}

/** The text with those characters written out, such as ⟨U+202E⟩. */
export function showHidden(text: string): string {
  return text.replace(INVISIBLE, (c) => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`);
}

export function removeHidden(text: string): string {
  return text.replace(INVISIBLE, "");
}

/** "#4 Add /healthz" for issue runs, the prompt's first line otherwise. */
export function runName(r: { issue?: number; issueTitle: string }): string {
  return r.issue ? `#${r.issue} ${r.issueTitle}` : r.issueTitle;
}

/** "hello#4", or "prompt" for runs without an issue. */
export function runRef(r: { repo: string; issue?: number }): string {
  return r.issue ? `${shortRepo(r.repo)}#${r.issue}` : "prompt";
}

/** A preview's port, as typed: digits, from PREVIEW_PORT_MIN to PREVIEW_PORT_MAX. */
export function validPort(port: string): boolean {
  const n = Number(port);
  return /^\d{1,5}$/.test(port) && n >= PREVIEW_PORT_MIN && n <= PREVIEW_PORT_MAX;
}
