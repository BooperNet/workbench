// Hash router: #/inbox, #/workbenches/remote, #/runs/r-104 …
import { useSyncExternalStore } from "react";

export type Route =
  | { name: "inbox" }
  | { name: "workbenches" }
  | { name: "services" }
  | { name: "lab" }
  | { name: "lab-run"; id: string }
  | { name: "new-workbench" }
  | { name: "workbench"; wb: string; tab: "overview" | "actions" | "runs" | "settings" }
  | { name: "run"; id: string }
  | { name: "plans" }
  | { name: "plan"; id: string }
  | { name: "activity"; tab: "audit" | "egress" }
  | { name: "console"; wb: string }
  | { name: "issue"; plan: string; ref: string }
  | { name: "new-plan" }
  | { name: "ask-planner"; run?: string }
  | { name: "proposal"; id: string }
  | { name: "plan-settings"; id: string }
  | { name: "unplanned" }
  | { name: "access"; tab: "network" | "credentials" }
  | { name: "credential"; id: string };

export function parse(hash: string): Route {
  const parts = hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  const [a, b, c] = parts;
  switch (a) {
    case "workbenches":
      if (b === "new") return { name: "new-workbench" };
      if (b) {
        // network/credentials were tabs once; they live in settings now.
        const tab = c === "runs" ? "runs" : c === "actions" ? "actions" : c === "settings" || c === "network" || c === "credentials" ? "settings" : "overview";
        return { name: "workbench", wb: b, tab };
      }
      return { name: "workbenches" };
    case "services":
      return { name: "services" };
    case "lab":
      return b === "runs" && c && /^lab-(run|attach|probe)-\d{8}-\d{6}$/.test(c) ? { name: "lab-run", id: c } : { name: "lab" };
    case "runs":
      return b ? { name: "run", id: b } : { name: "workbenches" };
    case "plans": {
      if (b === "unplanned") return { name: "unplanned" };
      if (b === "new") return { name: "new-plan" };
      if (b === "ask") return c ? { name: "ask-planner", run: c } : { name: "ask-planner" };
      if (b === "proposals" && c) return { name: "proposal", id: c };
      if (b && c === "settings") return { name: "plan-settings", id: b };
      if (b && c === "issues" && /^[^/]+\/[^/]+#[1-9]\d*$/.test(parts[3] ?? "")) return { name: "issue", plan: b, ref: parts[3]! };
      return b ? { name: "plan", id: b } : { name: "plans" };
    }
    case "activity":
      return { name: "activity", tab: b === "egress" ? "egress" : "audit" };
    case "console":
      return b ? { name: "console", wb: b } : { name: "workbenches" };
    case "access":
      if (b === "credentials" && c) return { name: "credential", id: c };
      return { name: "access", tab: b === "credentials" ? "credentials" : "network" };
    default:
      return { name: "inbox" };
  }
}

export function href(r: Route): string {
  switch (r.name) {
    case "inbox": return "#/inbox";
    case "workbenches": return "#/workbenches";
    case "new-workbench": return "#/workbenches/new";
    case "services": return "#/services";
    case "lab": return "#/lab";
    case "lab-run": return `#/lab/runs/${encodeURIComponent(r.id)}`;
    case "workbench": return `#/workbenches/${encodeURIComponent(r.wb)}${r.tab === "overview" ? "" : `/${r.tab}`}`;
    case "run": return `#/runs/${encodeURIComponent(r.id)}`;
    case "plans": return "#/plans";
    case "plan": return `#/plans/${encodeURIComponent(r.id)}`;
    case "activity": return `#/activity/${r.tab}`;
    case "console": return `#/console/${encodeURIComponent(r.wb)}`;
    case "issue": return `#/plans/${encodeURIComponent(r.plan)}/issues/${encodeURIComponent(r.ref)}`;
    case "unplanned": return "#/plans/unplanned";
    case "new-plan": return "#/plans/new";
    case "ask-planner": return r.run ? `#/plans/ask/${encodeURIComponent(r.run)}` : "#/plans/ask";
    case "proposal": return `#/plans/proposals/${encodeURIComponent(r.id)}`;
    case "plan-settings": return `#/plans/${encodeURIComponent(r.id)}/settings`;
    case "access": return `#/access/${r.tab}`;
    case "credential": return `#/access/credentials/${encodeURIComponent(r.id)}`;
  }
}

export function go(r: Route): void {
  location.hash = href(r);
}

export function useRoute(): Route {
  const hash = useSyncExternalStore(
    (l) => { addEventListener("hashchange", l); return () => removeEventListener("hashchange", l); },
    () => location.hash,
  );
  return parse(hash);
}
