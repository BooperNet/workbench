import { useCallback, useEffect } from "react";
import { Icon, Toast } from "./components/ui";
import { href, useRoute, type Route } from "./router";
import { Access, CredentialDetail } from "./screens/Access";
import { Activity } from "./screens/Activity";
import { Inbox } from "./screens/Inbox";
import { LoginConsole } from "./screens/LoginConsole";
import { IssueDetail } from "./screens/Issue";
import { NewPlan, PlanSettings } from "./screens/PlanEdit";
import { PlanDetail, PlanList, Unplanned } from "./screens/Plans";
import { RunDetail } from "./screens/RunDetail";
import { NewWorkbench, WorkbenchDetail, WorkbenchList } from "./screens/Workbenches";
import { actions, inboxCount, resetState, useStore } from "./store";

const NAV = [
  { key: "inbox", label: "Inbox", icon: "inbox", to: { name: "inbox" } },
  { key: "workbenches", label: "Workbenches", icon: "bench", to: { name: "workbenches" } },
  { key: "plans", label: "Plans", icon: "plan", to: { name: "plans" } },
  { key: "access", label: "Access", icon: "shield", to: { name: "access", tab: "network" } },
  { key: "activity", label: "Activity", icon: "activity", to: { name: "activity", tab: "audit" } },
] as const satisfies readonly { key: string; label: string; icon: string; to: Route }[];

function section(r: Route): (typeof NAV)[number]["key"] {
  switch (r.name) {
    case "inbox": return "inbox";
    case "plans": case "plan": case "issue": case "unplanned": case "new-plan": case "plan-settings": return "plans";
    case "activity": return "activity";
    case "access": case "credential": return "access";
    default: return "workbenches";
  }
}

function Screen({ route }: { route: Route }) {
  switch (route.name) {
    case "inbox": return <Inbox />;
    case "workbenches": return <WorkbenchList />;
    case "new-workbench": return <NewWorkbench />;
    case "workbench": return <WorkbenchDetail key={route.wb} name={route.wb} tab={route.tab} />;
    case "run": return <RunDetail key={route.id} id={route.id} />;
    case "plans": return <PlanList />;
    case "plan": return <PlanDetail key={route.id} id={route.id} />;
    case "issue": return <IssueDetail key={`${route.plan}#${route.number}`} planId={route.plan} number={route.number} />;
    case "unplanned": return <Unplanned />;
    case "new-plan": return <NewPlan />;
    case "plan-settings": return <PlanSettings key={route.id} id={route.id} />;
    case "activity": return <Activity tab={route.tab} />;
    case "console": return <LoginConsole key={route.wb} wb={route.wb} />;
    case "access": return <Access tab={route.tab} />;
    case "credential": return <CredentialDetail key={route.id} id={route.id} />;
  }
}

export function App() {
  const route = useRoute();
  const badge = useStore(inboxCount);
  const toast = useStore((s) => s.toast);
  const current = section(route);
  const dismiss = useCallback(() => actions.dismissToast(), []);

  // Mockup only: stream scripted events into the running run.
  useEffect(() => {
    const t = setInterval(() => actions.tick(), 2500);
    return () => clearInterval(t);
  }, []);

  useEffect(() => { window.scrollTo({ top: 0 }); }, [route.name, (route as { id?: string }).id, (route as { wb?: string }).wb]);

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand"><span className="brand-mark"><Icon name="bench" size={18} /></span> Workbench</div>
        <nav aria-label="Main">
          {NAV.map((n) => (
            <a key={n.key} href={href(n.to)} className={current === n.key ? "on" : ""} aria-current={current === n.key ? "page" : undefined}>
              <Icon name={n.icon} /> {n.label}
              {n.key === "inbox" && badge > 0 && <span className="badge">{badge}</span>}
            </a>
          ))}
        </nav>
        <div className="sidebar-foot tiny muted">
          <span className="mock-tag">Mockup</span> mock data ·{" "}
          <button className="link tiny" onClick={resetState}>reset</button>
        </div>
      </aside>

      <main className="main">
        <div className="topbar">
          <span className="brand"><span className="brand-mark"><Icon name="bench" size={16} /></span> Workbench</span>
          <span className="mock-tag" title="Mock data; actions only change this page">Mockup</span>
        </div>
        <Screen route={route} />
      </main>

      <nav className="tabbar" aria-label="Main">
        {NAV.map((n) => (
          <a key={n.key} href={href(n.to)} className={current === n.key ? "on" : ""} aria-current={current === n.key ? "page" : undefined}>
            <span className="tab-icon"><Icon name={n.icon} size={22} />
              {n.key === "inbox" && badge > 0 && <span className="badge">{badge}</span>}</span>
            <span className="tab-label">{n.label}</span>
          </a>
        ))}
      </nav>

      {toast && <Toast key={toast.id} text={toast.text} onDone={dismiss} />}
    </div>
  );
}
