import { showHidden } from "../format";
import { useEffect, useRef, type ReactNode } from "react";
import { Markdown } from "./Markdown";

export type Tone = "ok" | "warn" | "danger" | "info" | "neutral" | "accent";

export function Pill({ tone = "neutral", children, dot }: { tone?: Tone; children: ReactNode; dot?: boolean }) {
  return <span className={`pill pill-${tone}`}>{dot && <span className="pill-dot" />}{children}</span>;
}

export function Card({ children, className = "", onClick, href }: {
  children: ReactNode; className?: string; onClick?: () => void; href?: string;
}) {
  if (href) return <a className={`card card-link ${className}`} href={href}>{children}</a>;
  return <div className={`card ${className}`} onClick={onClick}>{children}</div>;
}

export function Section({ title, action, children, count }: {
  title: string; action?: ReactNode; children: ReactNode; count?: number;
}) {
  return (
    <section className="section">
      <div className="section-head">
        <h2>{title}{count !== undefined && <span className="count">{count}</span>}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function KeyVal({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="kv">
      {items.map(([k, v]) => (
        <div key={k}><dt>{k}</dt><dd>{v}</dd></div>
      ))}
    </dl>
  );
}

/**
 * Agent-written text, visibly marked. Verbatim by default; `md` renders it as
 * Markdown (safe: no HTML, link targets shown).
 */
export function Untrusted({ label = "Agent's reason", children, md = false }: { label?: string; children: string; md?: boolean }) {
  return (
    <figure className={`untrusted${md ? " untrusted-md" : ""}`}>
      <figcaption><Icon name="alert" size={12} /> {label} · written by the agent, untrusted</figcaption>
      {md ? <div className="untrusted-body"><Markdown source={showHidden(children)} /></div> : <blockquote>{showHidden(children)}</blockquote>}
    </figure>
  );
}

export function Segmented<T extends string>({ value, options, onChange, label }: {
  value: T; options: { value: T; label: ReactNode }[]; onChange: (v: T) => void; label: string;
}) {
  return (
    <div className="segmented" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={o.value === value}
          className={o.value === value ? "on" : ""} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Sheet({ open, title, onClose, children }: {
  open: boolean; title: string; onClose: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} className="sheet" onClose={onClose}
      onClick={(e) => { if (e.target === ref.current) onClose(); }}>
      <div className="sheet-body">
        <div className="sheet-head">
          <h3>{title}</h3>
          <button className="icon-btn" aria-label="Close" onClick={onClose}><Icon name="x" /></button>
        </div>
        {open && children}
      </div>
    </dialog>
  );
}

export function Meter({ segments, label }: {
  segments: { pct: number; tone: Tone; label: string; striped?: boolean }[]; label: string;
}) {
  return (
    <div className="meter" role="img" aria-label={label}>
      {segments.map((s, i) => (
        <span key={i} className={`meter-seg tone-${s.tone}${s.striped ? " striped" : ""}`}
          style={{ width: `${Math.max(0, Math.min(100, s.pct))}%` }} title={s.label} />
      ))}
    </div>
  );
}

const ICONS: Record<string, string> = {
  inbox: "M3 13h4l2 3h6l2-3h4M5 5h14l2 8v6H3v-6z",
  bench: "M4 7h16v4H4zM6 11v8M18 11v8M9 7V4h6v3",
  plan: "M5 4h14v16H5zM9 9h6M9 13h6M9 17h3",
  activity: "M3 12h4l3-8 4 16 3-8h4",
  plus: "M12 5v14M5 12h14",
  x: "M6 6l12 12M18 6L6 18",
  back: "M15 5l-7 7 7 7",
  alert: "M12 3l10 18H2zM12 10v5M12 18v.5",
  check: "M5 12l5 5 9-10",
  globe: "M12 3a9 9 0 100 18 9 9 0 000-18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18",
  key: "M14 10a4 4 0 11-8 0 4 4 0 018 0zM13 12l8 8M18 17l2-2",
  repo: "M6 3h11v18H6a2 2 0 01-2-2V5a2 2 0 012-2zM4 17h13",
  pr: "M6 3v18M18 9v12M6 6a2 2 0 100-.01M18 6a2 2 0 100-.01M8 6h6a4 4 0 014 4",
  server: "M4 4h16v6H4zM4 14h16v6H4zM8 7h.01M8 17h.01",
  flask: "M9 3h6M10 3v6l-5 9a2 2 0 002 3h10a2 2 0 002-3l-5-9V3M7.5 14h9",
  rocket: "M5 19l3-3M14 4c4 0 6 2 6 6l-7 7-6-6zM9 15l-4-1 3-4",
  play: "M7 5v14l12-7z",
  pause: "M7 5h3v14H7zM14 5h3v14h-3z",
  stop: "M6 6h12v12H6z",
  terminal: "M3 5h18v14H3zM7 9l3 3-3 3M12 15h5",
  shield: "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z",
  chevron: "M9 6l6 6-6 6",
  external: "M14 4h6v6M20 4l-9 9M18 14v6H4V6h6",
  eye: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 100 6 3 3 0 000-6z",
  refresh: "M4 12a8 8 0 0114-5l2 2M20 12a8 8 0 01-14 5l-2-2M20 5v4h-4M4 19v-4h4",
  clock: "M12 3a9 9 0 100 18 9 9 0 000-18zM12 7v5l3 2",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13",
};

export function Icon({ name, size = 18 }: { name: keyof typeof ICONS | string; size?: number }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICONS[name] ?? ""} />
    </svg>
  );
}

export function Toast({ text, onDone }: { text: string; onDone: () => void }) {
  useEffect(() => {
    const t = setTimeout(onDone, 2800);
    return () => clearTimeout(t);
  }, [text, onDone]);
  return <div className="toast" role="status">{text}</div>;
}
