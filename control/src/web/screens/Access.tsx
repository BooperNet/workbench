import { useState } from "react";
import type { Credential, NetworkRule } from "../../shared/types";
import { NewCredentialForm } from "../components/CredentialList";
import { Card, Empty, Icon, Pill, Section, Segmented, Sheet } from "../components/ui";
import { envVarError, placeholder } from "../credentials";
import { relTime, validHost } from "../format";
import { go, href } from "../router";
import { actions, credentialUsers, hostUsers, useStore } from "../store";

export type SecurityTab = "network" | "credentials" | "egress" | "audit";

/** One section for the gateway's rules (Access) and its logs (Activity). */
export function SecurityHead({ tab, intro }: { tab: SecurityTab; intro?: string }) {
  return (
    <header className="screen-head">
      <h1>Security</h1>
      {intro && <p className="muted">{intro}</p>}
      <Segmented label="Security" value={tab}
        onChange={(t) => go(t === "network" || t === "credentials" ? { name: "access", tab: t } : { name: "activity", tab: t })}
        options={[{ value: "network", label: "Network" }, { value: "credentials", label: "Credentials" },
          { value: "egress", label: "Egress" }, { value: "audit", label: "Audit" }]} />
    </header>
  );
}

export function Access({ tab }: { tab: "network" | "credentials" }) {
  return (
    <div className="screen">
      <SecurityHead tab={tab} intro="The rules workbenches draw from. Each workbench picks what it uses in its settings." />
      {tab === "network" ? <NetworkRules /> : <CredentialRules />}
    </div>
  );
}

// --- Network -------------------------------------------------------------------

function NetworkRules() {
  const rules = useStore((s) => s.rules);
  const creds = useStore((s) => s.credentials);
  const [edit, setEdit] = useState<NetworkRule>();
  const [host, setHost] = useState("");
  const [tier, setTier] = useState<NetworkRule["tier"]>("library");
  const [note, setNote] = useState("");
  const h = host.trim().toLowerCase();
  const exists = rules.some((r) => r.host === h);
  const valid = validHost(h) && !exists;
  const base = rules.filter((r) => r.tier === "base");
  const library = rules.filter((r) => r.tier === "library");
  const viaCred = (hostName: string) => creds.filter((c) => c.hosts.includes(hostName)).map((c) => c.name);

  return (
    <>
      <Card className="add-rule">
        <strong className="small">Add a host</strong>
        <form className="form" onSubmit={(e) => { e.preventDefault(); if (valid) { actions.addRule(h, tier, note.trim() || undefined); setHost(""); setNote(""); } }}>
          <input className="mono" placeholder="host.example.com or *.example.com" value={host} onChange={(e) => setHost(e.target.value)}
            autoCapitalize="off" autoCorrect="off" spellCheck={false} aria-label="Host" />
          {h && !validHost(h) && <small className="error">Not a host name or *.domain pattern.</small>}
          {exists && <small className="muted">Already a rule.</small>}
          <input placeholder="What it's for (optional)" value={note} onChange={(e) => setNote(e.target.value)} aria-label="Note" />
          <div className="row gap-s wrap between">
            <Segmented label="Tier" value={tier} onChange={setTier} options={[
              { value: "library", label: "Library (opt-in)" }, { value: "base", label: "Every workbench" },
            ]} />
            <button className="btn primary" disabled={!valid}><Icon name="plus" size={15} /> Add</button>
          </div>
          {tier === "base" && <small className="warn-text">Every workbench can reach it immediately.</small>}
        </form>
      </Card>

      <Section title="Library" count={library.length}>
        <p className="fine">Hosts a workbench can switch on in its settings or the create form. Approved requests land here.</p>
        <RuleList rules={library} onEdit={setEdit} viaCred={viaCred} />
      </Section>

      <Section title="Every workbench" count={base.length}>
        <p className="fine">The base allowlist. Keep it to what Claude Code, git and package installs need.</p>
        <RuleList rules={base} onEdit={setEdit} viaCred={viaCred} />
      </Section>

      <Sheet open={!!edit} title="Edit network rule" onClose={() => setEdit(undefined)}>
        {edit && <RuleEditor rule={edit} onDone={() => setEdit(undefined)} />}
      </Sheet>
    </>
  );
}

function RuleList({ rules, onEdit, viaCred }: {
  rules: NetworkRule[]; onEdit: (r: NetworkRule) => void; viaCred: (h: string) => string[];
}) {
  const state = useStore((s) => s);
  if (!rules.length) return <Empty>No rules.</Empty>;
  return (
    <ul className="list rules">
      {rules.map((r) => {
        const users = r.tier === "base" ? [] : hostUsers(state, r.host);
        const cred = viaCred(r.host);
        return (
          <li key={r.host}>
            <button type="button" className="list-row rule-row" onClick={() => onEdit(r)}>
              <span className="grow">
                <span className="mono host">{r.host}</span>
                {r.note && <span className="tiny">{r.note}</span>}
                <span className="tiny muted">
                  {r.source}
                  {r.tier === "library" && (users.length ? ` · used by ${users.join(", ")}` : " · not used")}
                  {cred.length > 0 && ` · credential ${cred.join(", ")}`}
                  {r.lastUsed && ` · ${relTime(r.lastUsed)}`}
                </span>
              </span>
              <Icon name="chevron" size={16} />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function RuleEditor({ rule, onDone }: { rule: NetworkRule; onDone: () => void }) {
  const state = useStore((s) => s);
  const [host, setHost] = useState(rule.host);
  const [note, setNote] = useState(rule.note ?? "");
  const [tier, setTier] = useState(rule.tier);
  const [keepOn, setKeepOn] = useState(true);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const h = host.trim().toLowerCase();
  const users = hostUsers(state, rule.host);
  const taken = h !== rule.host && state.rules.some((r) => r.host === h);
  const error = !validHost(h) ? "Not a host name or *.domain pattern" : taken ? "Another rule already has this host" : undefined;
  const dirty = h !== rule.host || note !== (rule.note ?? "") || tier !== rule.tier;
  const demoting = rule.tier === "base" && tier === "library";

  return (
    <div className="form">
      <label className="field">
        <span>Host</span>
        <input className="mono" value={host} onChange={(e) => setHost(e.target.value)} autoCapitalize="off" spellCheck={false} />
        {error ? <small className="error">{error}</small>
          : h !== rule.host && users.length > 0 && <small className="warn-text">Renamed in {users.join(", ")} too.</small>}
      </label>
      <label className="field">
        <span>Note</span>
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="What it's for" />
      </label>
      <div className="field">
        <span>Applies to</span>
        <Segmented label="Tier" value={tier} onChange={setTier} options={[
          { value: "library", label: "Workbenches that opt in" }, { value: "base", label: "Every workbench" },
        ]} />
        {rule.tier === "library" && tier === "base" && <small className="warn-text">Every workbench can reach it as soon as you save.</small>}
        {demoting && (
          <label className="row gap-s small">
            <input type="checkbox" checked={keepOn} onChange={(e) => setKeepOn(e.target.checked)} />
            Keep it switched on for the {state.workbenches.length} existing workbenches
          </label>
        )}
      </div>
      <div className="field">
        <span>Used by</span>
        <small className="muted">{users.length ? users.join(", ") : "No workbench"}</small>
      </div>
      <div className="actions">
        {confirmDelete ? (
          <button type="button" className="btn danger" onClick={() => { actions.deleteRule(rule.host); onDone(); }}>
            <Icon name="trash" size={15} /> Delete{users.length ? ` from ${users.length} workbench${users.length > 1 ? "es" : ""}` : ""}
          </button>
        ) : (
          <button type="button" className="btn danger" onClick={() => setConfirmDelete(true)}>Delete…</button>
        )}
        <button type="button" className="btn primary" disabled={!dirty || !!error} onClick={() => {
          actions.updateRule(rule.host, { host: h, note: note.trim() || undefined, tier }, demoting && keepOn);
          onDone();
        }}>Save</button>
      </div>
    </div>
  );
}

// --- Credentials ------------------------------------------------------------------

function CredentialRules() {
  const creds = useStore((s) => s.credentials);
  const state = useStore((s) => s);
  const [sheet, setSheet] = useState(false);
  return (
    <>
      <div className="row between gap-s">
        <p className="fine grow">Values stay in the control plane's secret store. Workbenches see a placeholder, or the real value for exposed ones.</p>
        <button className="btn primary" onClick={() => setSheet(true)}><Icon name="plus" size={15} /> New</button>
      </div>
      {creds.length === 0 && <Empty>No credentials stored.</Empty>}
      {creds.map((c) => {
        const users = credentialUsers(state, c.name);
        return (
          <Card key={c.name} href={href({ name: "credential", id: c.name })} className="cred-card">
            <div className="row between gap-s">
              <strong className="mono">{c.name}</strong>
              {c.delivery === "injected" ? <Pill tone="accent">injected</Pill> : <Pill tone="warn">exposed</Pill>}
            </div>
            <span className="small">{c.description}</span>
            <span className="tiny muted"><span className="mono">{c.hosts.join(", ")}</span> · {c.scope}</span>
            <span className="tiny muted">
              {users.length ? users.map((u) => `${u.workbench} as ${u.envVar}`).join(", ") : "not attached"}
              {" · "}value set {relTime(c.rotated ?? c.created)}
            </span>
          </Card>
        );
      })}
      <Sheet open={sheet} title="New credential" onClose={() => setSheet(false)}>
        <NewCredentialForm onDone={() => setSheet(false)} />
      </Sheet>
    </>
  );
}

export function CredentialDetail({ id }: { id: string }) {
  const c = useStore((s) => s.credentials.find((x) => x.name === id));
  const state = useStore((s) => s);
  if (!c) return <div className="screen"><Empty>No credential {id}. <a href={href({ name: "access", tab: "credentials" })}>Back</a></Empty></div>;
  const users = credentialUsers(state, c.name);
  return (
    <div className="screen">
      <header className="screen-head">
        <a className="back" href={href({ name: "access", tab: "credentials" })}><Icon name="back" size={16} /> Credentials</a>
        <h1 className="row gap-s mono">{c.name} {c.delivery === "injected" ? <Pill tone="accent">injected</Pill> : <Pill tone="warn">exposed</Pill>}</h1>
        <p className="muted small">Created {relTime(c.created)} · value set {relTime(c.rotated ?? c.created)}{c.lastUsed && ` · last injected ${relTime(c.lastUsed)}`}</p>
      </header>
      <CredentialEditor key={c.name + (c.rotated ?? "")} c={c} users={users.length} />
      <Section title="Used by" count={users.length}>
        {users.length === 0 ? <Empty>Not attached to any workbench.</Empty> : (
          <ul className="list">
            {users.map((u) => (
              <li key={u.workbench} className="list-row">
                <Icon name="bench" size={15} />
                <a className="grow" href={href({ name: "workbench", wb: u.workbench, tab: "settings" })}>{u.workbench}</a>
                <span className="mono small muted">{u.envVar}</span>
                <button className="icon-btn" aria-label={`Detach from ${u.workbench}`} onClick={() => actions.detachCredential(u.workbench, c.name)}>
                  <Icon name="x" size={15} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </Section>
      <ReplaceValue c={c} />
      <DeleteCredential c={c} users={users.map((u) => u.workbench)} />
    </div>
  );
}

const DEFAULT_HEADER = "Authorization";
const HEADER_RE = /^[A-Za-z0-9-]{1,64}$/;

function CredentialEditor({ c, users }: { c: Credential; users: number }) {
  const [description, setDescription] = useState(c.description);
  const [delivery, setDelivery] = useState(c.delivery);
  const [hosts, setHosts] = useState(c.hosts.join(", "));
  const [header, setHeader] = useState(c.header ?? DEFAULT_HEADER);
  const [scope, setScope] = useState(c.scope);
  const [envVar, setEnvVar] = useState(c.envVar);
  const hostList = hosts.split(/[\s,]+/).map((h) => h.trim().toLowerCase()).filter(Boolean);
  const bad = hostList.filter((h) => !validHost(h));
  const errors = [
    delivery === "injected" && hostList.length === 0 && "At least one host",
    bad.length > 0 && `Not valid: ${bad.join(", ")}`,
    delivery === "injected" && (!HEADER_RE.test(header) || /^(host|cookie|content-length)$/i.test(header)) && "Header: a header name such as Authorization",
    envVarError(envVar, []),
    !scope.trim() && "Describe what it can do",
  ].filter(Boolean) as string[];
  const patch = {
    ...(description !== c.description && { description }),
    ...(delivery !== c.delivery && { delivery }),
    ...(hostList.join(",") !== c.hosts.join(",") && { hosts: hostList }),
    ...(delivery === "injected" && header !== (c.header ?? DEFAULT_HEADER) && { header }),
    ...(scope !== c.scope && { scope }),
    ...(envVar !== c.envVar && { envVar }),
  };
  const dirty = Object.keys(patch).length > 0;
  return (
    <Section title="Rule">
      <div className="form">
        <label className="field"><span>Description</span>
          <input value={description} onChange={(e) => setDescription(e.target.value)} />
          <small className="muted">Agents in every workbench can see the name, description, hosts and what it can do, so they can ask for it. Never the value.</small></label>
        <div className="field">
          <span>Delivery</span>
          <Segmented label="Delivery" value={delivery} onChange={setDelivery} options={[
            { value: "injected", label: "Injected" }, { value: "exposed", label: "Exposed" },
          ]} />
          {delivery === "exposed" && c.delivery === "injected" && (
            <small className="warn-text">The real value will be put in the environment of {users || "every"} workbench{users === 1 ? "" : "es"} using it, readable by their agents.</small>
          )}
        </div>
        <label className="field"><span>Hosts</span>
          <input className="mono" value={hosts} onChange={(e) => setHosts(e.target.value)} autoCapitalize="off" spellCheck={false} />
          <small className="muted">{delivery === "injected" ? "Injected only here." : "Added to the allowlist of workbenches using it."}</small></label>
        {delivery === "injected" && (
          <label className="field"><span>Header</span>
            <input className="mono" value={header} onChange={(e) => setHeader(e.target.value)} spellCheck={false} />
            <small className="muted">The agent sends the placeholder <span className="mono">{placeholder(c.name)}</span> in this header (any scheme: Bearer, token, Basic); the gateway swaps in the real value.</small></label>
        )}
        <label className="field"><span>What it can do</span>
          <input value={scope} onChange={(e) => setScope(e.target.value)} /></label>
        <label className="field"><span>Default variable name</span>
          <input className="mono" value={envVar} onChange={(e) => setEnvVar(e.target.value.toUpperCase())} spellCheck={false} />
          <small className="muted">For new attachments. Workbenches keep the name they already use.</small></label>
        {errors.length > 0 && <p className="small error">{errors[0]}.</p>}
        <div className="actions">
          <button type="button" className="btn primary" disabled={!dirty || errors.length > 0}
            onClick={() => actions.updateCredential(c.name, patch)}>Save changes</button>
        </div>
        <p className="fine">Host and header changes apply to every workbench using it, live.</p>
      </div>
    </Section>
  );
}

function ReplaceValue({ c }: { c: Credential }) {
  const [value, setValue] = useState("");
  return (
    <Section title="Value">
      <div className="row gap-s">
        <input type="password" className="mono grow" value={value} onChange={(e) => setValue(e.target.value)}
          placeholder="paste the new value" autoComplete="off" aria-label="New value" />
        <button className="btn" disabled={!value} onClick={() => { actions.rotateCredential(c.name, value); setValue(""); }}>
          <Icon name="refresh" size={15} /> Replace
        </button>
      </div>
      <p className="fine">Write-only. {c.delivery === "injected"
        ? "Placeholders don't change, so workbenches keep working without a restart."
        : "Exposed: workbenches get the new value on their next run or restart."} Revoke the old value where it was issued.</p>
    </Section>
  );
}

function DeleteCredential({ c, users }: { c: Credential; users: string[] }) {
  const [confirm, setConfirm] = useState("");
  return (
    <Section title="Delete">
      <p className="muted small">{users.length ? `Detaches it from ${users.join(", ")}. ` : ""}The stored value is erased.</p>
      <div className="row gap-s">
        <input className="grow mono" placeholder={`type ${c.name} to confirm`} value={confirm}
          onChange={(e) => setConfirm(e.target.value)} aria-label="Confirm name" autoCapitalize="off" />
        <button className="btn danger" disabled={confirm !== c.name}
          onClick={() => { actions.deleteCredential(c.name); go({ name: "access", tab: "credentials" }); }}>
          <Icon name="trash" size={15} /> Delete
        </button>
      </div>
    </Section>
  );
}
