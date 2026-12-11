import { useCallback, useEffect, useState } from "react";
import { Icon, Toast } from "./components/ui";
import { href, useRoute, type Route } from "./router";
import { Access, CredentialDetail } from "./screens/Access";
import { Activity } from "./screens/Activity";
import { Inbox } from "./screens/Inbox";
import { LoginConsole } from "./screens/LoginConsole";
import { IssueDetail } from "./screens/Issue";
import { NewPlan, PlanSettings } from "./screens/PlanEdit";
import { AskPlanner, ProposalReview } from "./screens/Proposals";
import { PlanDetail, PlanList, Unplanned } from "./screens/Plans";
import { RunDetail } from "./screens/RunDetail";
import { Services } from "./screens/Services";
import { Lab, LabRunDetail } from "./screens/Lab";
import { NewWorkbench, WorkbenchDetail, WorkbenchList } from "./screens/Workbenches";
import { boot, disconnectGithub } from "./live";
import { actions, inboxCount, isLive, resetState, useStore } from "./store";

const NAV = [
  { key: "inbox", label: "Inbox", icon: "inbox", to: { name: "inbox" } },
  { key: "workbenches", label: "Workbenches", icon: "bench", to: { name: "workbenches" } },
  { key: "plans", label: "Plans", icon: "plan", to: { name: "plans" } },
  { key: "services", label: "Services", icon: "server", to: { name: "services" } },
  { key: "lab", label: "Lab", icon: "flask", to: { name: "lab" } },
  { key: "access", label: "Access", icon: "shield", to: { name: "access", tab: "network" } },
  { key: "activity", label: "Activity", icon: "activity", to: { name: "activity", tab: "audit" } },
] as const satisfies readonly { key: string; label: string; icon: string; to: Route }[];

function section(r: Route): (typeof NAV)[number]["key"] {
  switch (r.name) {
    case "inbox": return "inbox";
    case "plans": case "plan": case "issue": case "unplanned": case "new-plan": case "plan-settings": case "ask-planner": case "proposal": return "plans";
    case "activity": return "activity";
    case "services": return "services";
    case "lab": case "lab-run": return "lab";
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
    case "issue": return <IssueDetail key={`${route.plan} ${route.ref}`} planId={route.plan} issueRef={route.ref} />;
    case "unplanned": return <Unplanned />;
    case "new-plan": return <NewPlan />;
    case "ask-planner": return <AskPlanner key={route.run ?? "new"} run={route.run} />;
    case "proposal": return <ProposalReview key={route.id} id={route.id} />;
    case "plan-settings": return <PlanSettings key={route.id} id={route.id} />;
    case "activity": return <Activity tab={route.tab} />;
    case "services": return <Services />;
    case "lab": return <Lab />;
    case "lab-run": return <LabRunDetail key={route.id} name={route.id} />;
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
  const live = useStore((s) => s.live);
  const [booted, setBooted] = useState(false);

  useEffect(() => { void boot().finally(() => setBooted(true)); }, []);

  // Mockup only: stream scripted events into the running run.
  useEffect(() => {
    if (!booted || isLive()) return;
    const t = setInterval(() => actions.tick(), 2500);
    return () => clearInterval(t);
  }, [booted]);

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
          {live ? (
            <>
              <span className="live-tag">Live</span> {live.me.email}
              <br />GitHub: {live.me.github
                ? <>{live.me.github} · <button className="link tiny" onClick={() => void disconnectGithub()}>disconnect</button></>
                : live.me.canConnect ? <a href="/auth/github/start">connect</a> : "not configured"}
            </>
          ) : (
            <>
              <span className="mock-tag">Mockup</span> mock data ·{" "}
              <button className="link tiny" onClick={resetState}>reset</button>
            </>
          )}
        </div>
      </aside>

      <main className="main">
        <div className="topbar">
          <span className="brand"><span className="brand-mark"><Icon name="bench" size={16} /></span> Workbench</span>
          {live
            ? <span className="live-tag" title={`Signed in as ${live.me.email}`}>{live.busy > 0 ? "Working…" : "Live"}</span>
            : booted && <span className="mock-tag" title="Mock data; actions only change this page">Mockup</span>}
        </div>
        {booted ? <Screen route={route} /> : <div className="screen"><p className="muted">Loading…</p></div>}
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
