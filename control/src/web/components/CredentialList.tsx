import { useState } from "react";
import type { Credential, CredentialBinding } from "../../shared/types";
import { envValue, envVarError, placeholder } from "../credentials";
import { relTime, validHost } from "../format";
import { href } from "../router";
import { actions, useStore } from "../store";
import { Icon, Pill, Segmented, Sheet } from "./ui";

type Selected = Pick<CredentialBinding, "name" | "envVar"> & Partial<CredentialBinding>;

/**
 * Checklist of stored credentials. Checked ones become environment variables
 * in the workbench: a placeholder (injected) or the real value (exposed).
 */
export function CredentialList({ selected, recommended = [], onToggle, onEnv, github = true }: {
  selected: Selected[];
  recommended?: string[];
  onToggle: (c: Credential, on: boolean) => void;
  onEnv: (name: string, envVar: string) => void;
  github?: boolean;
}) {
  const all = useStore((s) => s.credentials);
  const [sheet, setSheet] = useState(false);
  return (
    <>
      <ul className="list creds">
        {github && (
          <li className="list-row cred-row builtin">
            <input type="checkbox" checked disabled aria-label="GitHub (from repository access)" />
            <span className="grow">
              <span className="row gap-s wrap"><strong className="mono">github</strong><Pill tone="accent">injected</Pill></span>
              <span className="tiny muted">Set by repository access. Installation tokens, one per permission set.</span>
              <span className="env mono tiny">GH_TOKEN={placeholder("github")}</span>
            </span>
          </li>
        )}
        {all.map((c) => {
          const b = selected.find((s) => s.name === c.name);
          return (
            <CredentialRow key={c.name} c={c} binding={b} recommended={recommended.includes(c.name)}
              others={selected.filter((s) => s.name !== c.name).map((s) => s.envVar)}
              onToggle={(on) => onToggle(c, on)} onEnv={(v) => onEnv(c.name, v)} />
          );
        })}
      </ul>
      <div className="row between gap-s wrap">
        <button type="button" className="btn" onClick={() => setSheet(true)}><Icon name="plus" size={15} /> New credential</button>
        <a className="small" href={href({ name: "access", tab: "credentials" })}>Manage credentials</a>
      </div>
      <Sheet open={sheet} title="New credential" onClose={() => setSheet(false)}>
        <NewCredentialForm onDone={(c) => { setSheet(false); if (c) onToggle(c, true); }} />
      </Sheet>
    </>
  );
}

function CredentialRow({ c, binding, recommended, others, onToggle, onEnv }: {
  c: Credential; binding?: Selected; recommended: boolean; others: string[];
  onToggle: (on: boolean) => void; onEnv: (v: string) => void;
}) {
  const [draft, setDraft] = useState<string>();
  const on = !!binding;
  const value = draft ?? binding?.envVar ?? c.envVar;
  const err = on ? envVarError(value, others) : undefined;
  return (
    <li className={`cred-row${on ? " on" : ""}`}>
      <label className="list-row">
        <input type="checkbox" checked={on} onChange={(e) => onToggle(e.target.checked)} />
        <span className="grow">
          <span className="row gap-s wrap">
            <strong className="mono">{c.name}</strong>
            {c.delivery === "injected" ? <Pill tone="accent">injected</Pill> : <Pill tone="warn">exposed</Pill>}
            {recommended && <span className="tiny accent-text">recommended by plan</span>}
          </span>
          <span className="tiny muted">{c.description}</span>
          <span className="tiny muted">
            {c.delivery === "injected" ? "Injected on " : "For "}<span className="mono">{c.hosts.join(", ")}</span> · {c.scope}
          </span>
          <span className="tiny muted">
            {c.usedBy.length ? `used by ${c.usedBy.join(", ")}` : "not used yet"}{c.lastUsed && ` · ${relTime(c.lastUsed)}`}
            {binding?.addedBy === "request" && " · approved request"}
            {binding?.untilRun && " · until its run ends"}
            {binding?.expires && ` · expires ${relTime(binding.expires)}`}
          </span>
        </span>
      </label>
      {on && (
        <div className="cred-env">
          <div className="env-edit mono">
            <input value={value} aria-label={`Variable name for ${c.name}`} spellCheck={false} autoCapitalize="characters"
              onChange={(e) => setDraft(e.target.value.toUpperCase())}
              onBlur={() => { if (draft !== undefined && !envVarError(draft, others)) onEnv(draft); }} />
            <span className="env-val">= {envValue(c)}</span>
          </div>
          {err && <small className="error">{err}</small>}
          {c.delivery === "exposed" && (
            <p className="warn-line"><Icon name="alert" size={13} /> The real value is in the workbench. The agent and anything it runs can read it, and it can end up in logs and transcripts.</p>
          )}
        </div>
      )}
    </li>
  );
}

const HEADERS = ["Authorization", "X-API-Key"];
const HEADER_RE = /^[A-Za-z0-9-]{1,64}$/;

export function NewCredentialForm({ onDone }: { onDone: (c?: Credential) => void }) {
  const existing = useStore((s) => s.credentials.map((c) => c.name));
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [envVar, setEnvVar] = useState("");
  const [envEdited, setEnvEdited] = useState(false);
  const [delivery, setDelivery] = useState<Credential["delivery"]>("injected");
  const [hosts, setHosts] = useState("");
  const [header, setHeader] = useState(HEADERS[0]!);
  const [scope, setScope] = useState("");
  const [value, setValue] = useState("");

  const hostList = hosts.split(/[\s,]+/).map((h) => h.trim().toLowerCase()).filter(Boolean);
  const badHosts = hostList.filter((h) => !validHost(h));
  const env = envEdited ? envVar : name.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  const errors = [
    !/^[a-z][a-z0-9-]{1,30}$/.test(name) && "Name: lower-case letters, digits and dashes",
    existing.includes(name) && "A credential with this name exists",
    envVarError(env, []),
    delivery === "injected" && hostList.length === 0 && "At least one host",
    badHosts.length > 0 && `Not valid: ${badHosts.join(", ")}`,
    delivery === "injected" && (!HEADER_RE.test(header) || /^(host|cookie|content-length)$/i.test(header)) && "Header: a header name such as Authorization",
    !scope.trim() && "Describe what the credential can do",
    !value && "Paste the value",
  ].filter(Boolean) as string[];

  return (
    <div className="form">
      <label className="field">
        <span>Name</span>
        <input className="mono" value={name} onChange={(e) => setName(e.target.value.toLowerCase())}
          placeholder="e.g. stripe-test" autoCapitalize="off" spellCheck={false} />
      </label>
      <label className="field">
        <span>Description</span>
        <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What it's for" />
        <small className="muted">Agents in every workbench can see the name, description, hosts and what it can do, so they can ask for it. Never the value.</small>
      </label>
      <div className="field">
        <span>Delivery</span>
        <Segmented label="Delivery" value={delivery} onChange={setDelivery} options={[
          { value: "injected", label: "Injected (recommended)" }, { value: "exposed", label: "Exposed" },
        ]} />
        <small className={delivery === "exposed" ? "warn-text" : "muted"}>{delivery === "injected"
          ? "The workbench gets a placeholder. The gateway puts the real value in the request header, only on the hosts below."
          : "The workbench gets the real value. Only for clients the gateway can't inject into (database URLs, SSH, request signing)."}</small>
      </div>
      <label className="field">
        <span>Hosts</span>
        <input className="mono" value={hosts} onChange={(e) => setHosts(e.target.value)} placeholder="api.example.com"
          autoCapitalize="off" spellCheck={false} />
        <small className="muted">{delivery === "injected" ? "Injected only here; reachable from workbenches that use it." : "Optional: added to the allowlist of workbenches that use it."}</small>
      </label>
      {delivery === "injected" && (
        <div className="field">
          <span>Header</span>
          <Segmented label="Header" value={HEADERS.includes(header) ? header : "custom"}
            onChange={(v) => setHeader(v === "custom" ? "X-Custom-Key" : v)}
            options={[...HEADERS.map((h) => ({ value: h, label: h })), { value: "custom", label: "Custom" }]} />
          <input className="mono" value={header} onChange={(e) => setHeader(e.target.value)} aria-label="Header name" spellCheck={false} />
          <small className="muted">The agent's tool sends the placeholder in this header, as in <span className="mono">Authorization: Bearer $VAR</span>; the gateway swaps in the real value. Bearer, token and Basic all work.</small>
        </div>
      )}
      <label className="field">
        <span>Variable name</span>
        <input className="mono" value={env} onChange={(e) => { setEnvVar(e.target.value.toUpperCase()); setEnvEdited(true); }}
          spellCheck={false} autoCapitalize="characters" />
        <small className="muted">Default for workbenches; each can rename it.</small>
      </label>
      <label className="field">
        <span>What it can do</span>
        <input value={scope} onChange={(e) => setScope(e.target.value)} placeholder="e.g. test mode, read-only" />
        <small className="muted">Shown on approval screens. Keep the credential itself as narrow as possible.</small>
      </label>
      <label className="field">
        <span>Value</span>
        <input type="password" className="mono" value={value} onChange={(e) => setValue(e.target.value)}
          autoComplete="off" spellCheck={false} placeholder="paste from Proton Pass" />
        <small className="muted">Write-only. Stored in the control plane's secret store and never shown again.</small>
      </label>
      {errors.length > 0 && <p className="small muted">{errors[0]}.</p>}
      <div className="actions">
        <button type="button" className="btn" onClick={() => onDone()}>Cancel</button>
        <button type="button" className="btn primary" disabled={errors.length > 0} onClick={() => {
          const c = { name, description: description || name, envVar: env, delivery, hosts: hostList,
            header: delivery === "injected" ? header : undefined, scope };
          actions.createCredential(c, value);
          onDone({ ...c, created: new Date().toISOString(), usedBy: [] });
        }}>Store credential</button>
      </div>
    </div>
  );
}
