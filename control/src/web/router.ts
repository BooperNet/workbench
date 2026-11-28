// Hash router: #/inbox, #/workbenches/remote, #/runs/r-104 …
import { useSyncExternalStore } from "react";

export type Route =
  | { name: "inbox" }
  | { name: "workbenches" }
  | { name: "new-workbench" }
  | { name: "workbench"; wb: string; tab: "overview" | "runs" | "network" | "credentials" | "settings" }
  | { name: "run"; id: string }
  | { name: "plans" }
  | { name: "plan"; id: string }
  | { name: "activity"; tab: "audit" | "egress" }
  | { name: "console"; wb: string };

export function parse(hash: string): Route {
  const parts = hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  const [a, b, c] = parts;
  switch (a) {
    case "workbenches":
      if (b === "new") return { name: "new-workbench" };
      if (b) {
        const tab = c === "runs" || c === "network" || c === "credentials" || c === "settings" ? c : "overview";
        return { name: "workbench", wb: b, tab };
      }
      return { name: "workbenches" };
    case "runs":
      return b ? { name: "run", id: b } : { name: "workbenches" };
    case "plans":
      return b ? { name: "plan", id: b } : { name: "plans" };
    case "activity":
      return { name: "activity", tab: b === "egress" ? "egress" : "audit" };
    case "console":
      return b ? { name: "console", wb: b } : { name: "workbenches" };
    default:
      return { name: "inbox" };
  }
}

export function href(r: Route): string {
  switch (r.name) {
    case "inbox": return "#/inbox";
    case "workbenches": return "#/workbenches";
    case "new-workbench": return "#/workbenches/new";
    case "workbench": return `#/workbenches/${encodeURIComponent(r.wb)}${r.tab === "overview" ? "" : `/${r.tab}`}`;
    case "run": return `#/runs/${encodeURIComponent(r.id)}`;
    case "plans": return "#/plans";
    case "plan": return `#/plans/${encodeURIComponent(r.id)}`;
    case "activity": return `#/activity/${r.tab}`;
    case "console": return `#/console/${encodeURIComponent(r.wb)}`;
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
