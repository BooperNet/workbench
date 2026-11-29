import { useState } from "react";
import type { EnvVariable } from "../../shared/types";
import { variableError } from "../credentials";
import { Icon } from "./ui";

/** First problem in a list of variables, if any. `taken`: names credentials use. */
export function variablesError(vars: EnvVariable[], taken: string[]): string | undefined {
  for (const [i, v] of vars.entries()) {
    const err = variableError(v, [...taken, ...vars.filter((_, j) => j !== i).map((x) => x.name)]);
    if (err) return err;
  }
  return undefined;
}

/** Rows of plain, non-secret NAME=value pairs. */
export function VariableRows({ value, onChange, taken = [] }: {
  value: EnvVariable[]; onChange: (v: EnvVariable[]) => void; taken?: string[];
}) {
  const set = (i: number, patch: Partial<EnvVariable>) => onChange(value.map((v, j) => (j === i ? { ...v, ...patch } : v)));
  const error = variablesError(value, taken);
  return (
    <>
      {value.map((v, i) => (
        <div key={i} className="row gap-s variable-row">
          <input className="mono" value={v.name} placeholder="NAME" aria-label="Variable name" spellCheck={false}
            autoCapitalize="characters" autoCorrect="off" onChange={(e) => set(i, { name: e.target.value.toUpperCase() })} />
          <input className="mono" value={v.value} placeholder="value" aria-label={`Value of ${v.name || "the variable"}`}
            spellCheck={false} autoCapitalize="off" autoCorrect="off" maxLength={500} onChange={(e) => set(i, { value: e.target.value })} />
          <button type="button" className="icon-btn" aria-label={`Remove ${v.name || "variable"}`}
            onClick={() => onChange(value.filter((_, j) => j !== i))}><Icon name="x" size={13} /></button>
        </div>
      ))}
      {error && <small className="error">{error}</small>}
      <div>
        <button type="button" className="btn" disabled={value.length >= 30}
          onClick={() => onChange([...value, { name: "", value: "" }])}><Icon name="plus" size={15} /> Add variable</button>
      </div>
      <p className="fine">Agents can read these, and they can end up in logs. Use a credential for anything secret.</p>
    </>
  );
}

/** Variables of an existing workbench, saved explicitly. */
export function VariablesEditor({ variables, taken, onSave }: {
  variables: EnvVariable[]; taken: string[]; onSave: (v: EnvVariable[]) => void;
}) {
  const [draft, setDraft] = useState(variables);
  const dirty = JSON.stringify(draft) !== JSON.stringify(variables);
  return (
    <>
      <VariableRows value={draft} onChange={setDraft} taken={taken} />
      <div className="actions">
        <button type="button" className="btn" disabled={!dirty} onClick={() => setDraft(variables)}>Discard</button>
        <button type="button" className="btn primary" disabled={!dirty || !!variablesError(draft, taken)}
          onClick={() => onSave(draft)}>Save variables</button>
      </div>
    </>
  );
}
