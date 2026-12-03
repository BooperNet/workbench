import { useState } from "react";
import type { Plan } from "../../shared/types";
import { shortRef, shortRepo } from "../format";
import { actions, isClosed } from "../store";
import { Segmented } from "./ui";

/**
 * Complete or delete a plan: asks first, says which issues close and how,
 * and whether its workbench goes too.
 */
export function ClosePlanForm({ plan, reason, onCancel, onDone }: {
  plan: Plan; reason: "completed" | "not_planned"; onCancel: () => void; onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [workbench, setWorkbench] = useState<"keep" | "destroy">("keep");
  // A plan GitHub can't read can still be removed, leaving GitHub as it is.
  const [forget, setForget] = useState(false);
  const complete = reason === "completed";
  const open = plan.issues.filter((i) => !isClosed(i));
  const going = plan.issues.filter((i) => ["running", "blocked"].includes(i.state));
  const prs = open.filter((i) => i.pr);
  const parent = `${shortRepo(plan.parent.repo)}#${plan.parent.number}`;
  const as = complete ? "completed" : "not planned";
  return (
    <div className="form">
      {forget ? (
        <p className="small">Removes the plan from the control panel. Nothing changes on GitHub.</p>
      ) : (
        <p className="small">
          Closes {open.length ? <>its {open.length} open issue{open.length > 1 ? "s" : ""} and </> : null}the
          parent issue <span className="mono">{parent}</span> on GitHub as {as}, as you, then removes the plan from
          the control panel. {complete ? "Issues closed before keep their reason." : "Issues that are already done stay completed."}
        </p>
      )}
      {!forget && complete && open.length > 0 && (
        <p className="small">
          Not done yet, and closed as completed too: {open.map((i) => <span key={i.ref} className="mono">{shortRef(i.ref)} </span>)}
        </p>
      )}
      {!forget && prs.length > 0 && (
        <p className="small warn-text">
          {prs.length === 1 ? "An issue has an open pull request" : `${prs.length} issues have pull requests`}. Closing
          issues doesn't merge or close them; do that from the inbox.
        </p>
      )}
      {plan.error && !complete && (
        <label className="row gap-s small">
          <input type="checkbox" checked={forget} onChange={(e) => setForget(e.target.checked)} />
          <span>GitHub can't be read for this plan. Only remove it here, and leave GitHub as it is.</span>
        </label>
      )}
      {plan.workbench && (
        <div className="setting">
          <div><strong>Workbench {plan.workbench}</strong>
            <p className="muted small">{workbench === "destroy"
              ? "Destroyed: containers, volumes and networks go. Run logs are archived."
              : "Kept, as a standalone workbench with the plan's setup."}</p></div>
          <Segmented label={`What happens to ${plan.workbench}`} value={workbench} onChange={setWorkbench}
            options={[{ value: "keep", label: "Keep" }, { value: "destroy", label: "Destroy" }]} />
        </div>
      )}
      {going.length > 0 && (
        <p className="small warn-text">
          {going.map((i) => shortRef(i.ref)).join(", ")} {going.length > 1 ? "have runs" : "has a run"} that hasn't ended. Answer or stop it first.
        </p>
      )}
      <div className="actions">
        <button className="btn" disabled={busy} onClick={onCancel}>Cancel</button>
        <button className={`btn ${complete ? "primary" : "danger"}`} disabled={busy || going.length > 0} onClick={async () => {
          setBusy(true);
          const ok = await actions.closePlan(plan.id, forget ? "forget" : reason, workbench === "destroy");
          setBusy(false);
          if (ok) onDone();
        }}>
          {busy ? "Closing…" : complete ? "Complete plan" : forget ? "Remove plan" : "Delete plan"}
          {!busy && workbench === "destroy" && ` and ${plan.workbench}`}
        </button>
      </div>
    </div>
  );
}
