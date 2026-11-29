import { useState } from "react";
import type { Access, ManagedRepo, RepoGrant, Scope, WorkbenchSpec } from "../../shared/types";
import { shortRepo } from "../format";
import { grantFor, grantWarnings, PRESETS, presetOf, SCOPE_LABEL, setAccess, summary, WRITABLE, type Preset } from "../grants";
import { useStore } from "../store";
import { CredentialList } from "./CredentialList";
import { HostChecklist } from "./HostChecklist";
import { VariableRows } from "./VariableList";
import { Icon, Pill, Section, Segmented } from "./ui";

const SCOPES: Scope[] = ["contents", "pullRequests", "issues", "actions", "checks"];

function AccessControl({ scope, value, onChange }: { scope: Scope; value: Access; onChange: (a: Access) => void }) {
  const opts: { value: Access; label: string }[] = [{ value: "none", label: "None" }, { value: "read", label: "Read" }];
  if (WRITABLE[scope]) opts.push({ value: "write", label: "Write" });
  return (
    <div className="scope-row">
      <span className="small">{SCOPE_LABEL[scope]}</span>
      <Segmented label={`${SCOPE_LABEL[scope]} access`} value={value} onChange={onChange} options={opts} />
    </div>
  );
}

export function RepoRow({ meta, grant, issueRepo, recommended, onChange }: {
  meta: ManagedRepo; grant?: RepoGrant; issueRepo: boolean; recommended?: RepoGrant;
  onChange: (g: RepoGrant | undefined) => void;
}) {
  const [details, setDetails] = useState(false);
  const on = !!grant;
  const preset = grant ? presetOf(grant) : "work";
  const showDetails = on && (details || preset === "custom");
  const warns = grant ? grantWarnings(grant, meta) : [];
  if (issueRepo && !on) warns.push("This is the issue's repo; the run needs it.");

  if (meta.excluded) {
    return (
      <li className="repo-row disabled">
        <div className="repo-head">
          <input type="checkbox" disabled aria-label={`${meta.repo} (excluded)`} />
          <div className="grow"><span className="mono">{shortRepo(meta.repo)}</span>
            <div className="tiny muted">{meta.excluded}</div></div>
        </div>
      </li>
    );
  }
  return (
    <li className={`repo-row${on ? " on" : ""}`}>
      <label className="repo-head">
        <input type="checkbox" checked={on}
          onChange={(e) => onChange(e.target.checked ? (recommended ?? grantFor(meta.repo)) : undefined)} />
        <div className="grow">
          <div className="row gap-s wrap">
            <span className="mono repo-name">{shortRepo(meta.repo)}</span>
            {meta.private ? <Pill>private</Pill> : <Pill>public</Pill>}
            {issueRepo && <Pill tone="accent">issue</Pill>}
          </div>
          <div className="tiny muted">{on ? summary(grant!) : meta.description}</div>
        </div>
      </label>
      {on && (
        <div className="repo-body">
          <Segmented<Preset> label={`${meta.repo} access`} value={preset}
            onChange={(p) => {
              if (p === "custom") { setDetails(true); return; }
              onChange(grantFor(meta.repo, p));
              setDetails(false);
            }}
            options={[
              { value: "read", label: "Read" },
              { value: "work", label: "Read & write" },
              { value: "custom", label: "Custom" },
            ]} />
          {preset !== "custom" && !details && <p className="tiny muted">{PRESETS[preset].hint}.</p>}
          {showDetails && (
            <div className="scopes">
              {SCOPES.map((s) => (
                <AccessControl key={s} scope={s} value={grant![s]} onChange={(a) => onChange(setAccess(grant!, s, a))} />
              ))}
              <p className="tiny muted">Actions and checks are read-only: re-running workflows is yours.</p>
            </div>
          )}
          {!showDetails && <button type="button" className="link tiny" onClick={() => setDetails(true)}>Show each permission</button>}
          {warns.map((w) => <p key={w} className="warn-line"><Icon name="alert" size={13} /> {w}</p>)}
        </div>
      )}
      {!on && issueRepo && <p className="warn-line repo-warn"><Icon name="alert" size={13} /> {warns[0]}</p>}
    </li>
  );
}

/** What a save would change, in words: "+docs (read)", "−site", "hello: issues write → read". */
export function grantChanges(before: RepoGrant[], after: RepoGrant[]): string[] {
  const out: string[] = [];
  for (const g of after) {
    const old = before.find((x) => x.repo === g.repo);
    if (!old) { out.push(`Add ${shortRepo(g.repo)} (${summary(g)})`); continue; }
    for (const sc of SCOPES) {
      if (old[sc] !== g[sc]) out.push(`${shortRepo(g.repo)}: ${SCOPE_LABEL[sc].toLowerCase()} ${old[sc]} → ${g[sc]}`);
    }
  }
  for (const g of before) if (!after.some((x) => x.repo === g.repo)) out.push(`Remove ${shortRepo(g.repo)}`);
  return out;
}

/** Repositories and permissions of an existing workbench, saved explicitly. */
export function RepoGrantsEditor({ grants, onSave, note }: {
  grants: RepoGrant[]; onSave: (g: RepoGrant[]) => void; note?: string;
}) {
  const managed = useStore((s) => s.repos);
  const [draft, setDraft] = useState<RepoGrant[]>(grants);
  // Repos it has that the App no longer lists still show, so they can be removed.
  const rows: ManagedRepo[] = [
    ...managed,
    ...grants.filter((g) => !managed.some((m) => m.repo === g.repo))
      .map((g) => ({ repo: g.repo, private: true, description: "Not in the App installation any more" })),
  ];
  const order = rows.map((m) => m.repo);
  const set = (repo: string, g: RepoGrant | undefined) => setDraft((d) => {
    const rest = d.filter((x) => x.repo !== repo);
    return g ? [...rest, g].sort((a, b) => order.indexOf(a.repo) - order.indexOf(b.repo)) : rest;
  });
  const changes = grantChanges(grants, draft);
  return (
    <>
      <ul className="repos">
        {rows.map((m) => (
          <RepoRow key={m.repo} meta={m} grant={draft.find((g) => g.repo === m.repo)} issueRepo={false}
            onChange={(g) => set(m.repo, g)} />
        ))}
      </ul>
      {changes.length > 0 && (
        <div className="tiny additions">
          <strong>Will change</strong>
          <ul className="plain">{changes.map((c) => <li key={c}>{c}</li>)}</ul>
        </div>
      )}
      {draft.length === 0 && <p className="small error">A workbench needs at least one repository.</p>}
      <div className="actions">
        <button type="button" className="btn" disabled={changes.length === 0} onClick={() => setDraft(grants)}>Discard</button>
        <button type="button" className="btn primary" disabled={changes.length === 0 || draft.length === 0}
          onClick={() => onSave(draft)}>Save permissions</button>
      </div>
      {note && <p className="fine">{note}</p>}
    </>
  );
}

// --- Hosts --------------------------------------------------------------------

/**
 * Repositories and permissions, credentials and network for a workbench
 * setup. Used by the create form, new plan and plan settings.
 */
export function SetupEditor({ spec, setSpec, recommended, issueRepo }: {
  spec: WorkbenchSpec;
  setSpec: (f: (s: WorkbenchSpec) => WorkbenchSpec) => void;
  recommended?: WorkbenchSpec;
  issueRepo?: string;
}) {
  const creds = useStore((s) => s.credentials);
  const repos = useStore((s) => s.repos);
  const [extraHosts, setExtraHosts] = useState<string[]>([]);
  const locked = new Map<string, string>();
  for (const c of creds) {
    if (spec.credentials.some((b) => b.name === c.name)) c.hosts.forEach((h) => { if (!locked.has(h)) locked.set(h, c.name); });
  }
  const grantOf = (repo: string) => spec.grants.find((g) => g.repo === repo);
  const setGrant = (repo: string, g: RepoGrant | undefined) => setSpec((s) => {
    const rest = s.grants.filter((x) => x.repo !== repo);
    const order = repos.map((m) => m.repo);
    return { ...s, grants: g ? [...rest, g].sort((a, b) => order.indexOf(a.repo) - order.indexOf(b.repo)) : rest };
  });
  return (
    <>
      <Section title="Repositories and access">
        <ul className="repos">
          {repos.length === 0 && <li className="muted small">No repositories: the GitHub App isn't installed on any yet.</li>}
          {repos.map((m) => (
            <RepoRow key={m.repo} meta={m} grant={grantOf(m.repo)} issueRepo={issueRepo === m.repo}
              recommended={recommended?.grants.find((g) => g.repo === m.repo)}
              onChange={(g) => setGrant(m.repo, g)} />
          ))}
        </ul>
        <p className="fine">Only repos the GitHub App is installed on. Merging, settings, secrets, workflow runs, deployments and pushes to main are never allowed, whatever is picked here.</p>
      </Section>

      <Section title="Credentials">
        <CredentialList selected={spec.credentials} recommended={recommended?.credentials.map((c) => c.name) ?? []}
          onToggle={(c, on) => setSpec((s) => ({
            ...s,
            credentials: on
              ? [...s.credentials.filter((x) => x.name !== c.name),
                 recommended?.credentials.find((x) => x.name === c.name) ?? { name: c.name, envVar: c.envVar }]
              : s.credentials.filter((x) => x.name !== c.name),
          }))}
          onEnv={(n, envVar) => setSpec((s) => ({ ...s, credentials: s.credentials.map((x) => (x.name === n ? { ...x, envVar } : x)) }))} />
        <p className="fine">Each one becomes an environment variable. Injected credentials hold a placeholder; the gateway adds the real value on their hosts only.</p>
      </Section>

      <Section title="Variables">
        <VariableRows value={spec.variables ?? []} taken={spec.credentials.map((c) => c.envVar)}
          onChange={(variables) => setSpec((s) => ({ ...s, variables }))} />
      </Section>

      <Section title="Network">
        <HostChecklist selected={spec.hosts} recommended={recommended?.hosts ?? []} extra={extraHosts} locked={locked}
          onToggle={(h, on) => setSpec((s) => ({ ...s, hosts: on ? [...s.hosts, h] : s.hosts.filter((x) => x !== h) }))}
          onAdd={(h) => { setExtraHosts((x) => (x.includes(h) ? x : [...x, h])); setSpec((s) => (s.hosts.includes(h) ? s : { ...s, hosts: [...s.hosts, h] })); }} />
        <label className="setting">
          <div><strong>Log-only mode</strong><p className="muted small">Allow everything and record it, to learn what a new workload needs.</p></div>
          <input type="checkbox" className="switch" checked={!!spec.logOnly} onChange={(e) => { const v = e.target.checked; setSpec((s) => ({ ...s, logOnly: v })); }} />
        </label>
      </Section>
    </>
  );
}
