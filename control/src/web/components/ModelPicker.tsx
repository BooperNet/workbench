import { useState } from "react";
import { MODEL_RE, MODELS } from "../../shared/types";

const OTHER = "\u0000other";

export const modelLabel = (id?: string): string => MODELS.find((m) => m.id === id)?.label ?? id ?? "Claude Code's default";

/**
 * A model from the list, or any ID or alias typed in. `undefined` is the
 * fallback, named by `fallback` (Claude Code's default, or the workbench's).
 * `ok` is false while "Other…" has no valid name typed in.
 */
export function ModelPicker({ value, onChange, fallback = "Claude Code's default", label = "Model" }: {
  value: string | undefined; onChange: (v: string | undefined, ok: boolean) => void; fallback?: string; label?: string;
}) {
  const known = value === undefined || MODELS.some((m) => m.id === value);
  const [other, setOther] = useState(!known);
  const [typed, setTyped] = useState(known ? "" : value ?? "");
  const bad = other && typed.trim() !== "" && !MODEL_RE.test(typed.trim());
  return (
    <div className="row gap-s wrap">
      <select aria-label={label} value={other ? OTHER : value ?? ""} onChange={(e) => {
        const v = e.target.value;
        if (v === OTHER) {
          setOther(true);
          const t = typed.trim();
          onChange(MODEL_RE.test(t) ? t : undefined, MODEL_RE.test(t));
          return;
        }
        setOther(false);
        onChange(v || undefined, true);
      }}>
        <option value="">{fallback}</option>
        {MODELS.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
        <option value={OTHER}>Other…</option>
      </select>
      {other && (
        <input className="mono grow" value={typed} placeholder="model ID or alias, e.g. opus" aria-label={`${label} ID`}
          aria-invalid={bad} autoCapitalize="off" spellCheck={false}
          onChange={(e) => {
            setTyped(e.target.value);
            const t = e.target.value.trim();
            onChange(MODEL_RE.test(t) ? t : undefined, MODEL_RE.test(t));
          }} />
      )}
      {bad && <small className="warn-text">Letters, digits, dots, dashes and [ ] only.</small>}
    </div>
  );
}
