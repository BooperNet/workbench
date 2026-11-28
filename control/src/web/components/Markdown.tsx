import { useRef, useState, type ReactNode } from "react";
import { parseMarkdown, type Block, type Inline } from "../markdown";
import { Icon } from "./ui";

function renderInline(c: Inline[]): ReactNode[] {
  return c.map((n, i) => {
    switch (n.t) {
      case "text": return <span key={i}>{n.v}</span>;
      case "code": return <code key={i}>{n.v}</code>;
      case "strong": return <strong key={i}>{renderInline(n.c)}</strong>;
      case "em": return <em key={i}>{renderInline(n.c)}</em>;
      case "del": return <del key={i}>{renderInline(n.c)}</del>;
      case "link": {
        // Show where a link goes: agent-written text could disguise it.
        const host = /^https?:\/\//i.test(n.href) ? new URL(n.href).host : "";
        const label = renderInline(n.c);
        return (
          <a key={i} href={n.href} target="_blank" rel="noreferrer noopener">
            {label}{host && !n.href.includes(String((n.c[0] as { v?: string })?.v ?? "")) && <span className="md-host"> ({host})</span>}
          </a>
        );
      }
    }
  });
}

function renderBlock(b: Block, i: number): ReactNode {
  switch (b.t) {
    case "h": {
      const H = (`h${Math.min(6, b.level + 2)}`) as "h3" | "h4" | "h5" | "h6";
      return <H key={i} className="md-h">{renderInline(b.c)}</H>;
    }
    case "p": return <p key={i}>{renderInline(b.c)}</p>;
    case "code": return <pre key={i}><code>{b.v}</code></pre>;
    case "quote": return <blockquote key={i}>{b.c.map(renderBlock)}</blockquote>;
    case "hr": return <hr key={i} />;
    case "list": {
      const L = b.ordered ? "ol" : "ul";
      return (
        <L key={i} className={b.items.some((x) => x.task) ? "md-tasks" : undefined}>
          {b.items.map((it, k) => (
            <li key={k} className={it.task ? "md-task" : undefined}>
              {it.task && <input type="checkbox" checked={!!it.done} readOnly disabled aria-label={it.done ? "done" : "not done"} />}
              <span>{renderInline(it.c)}</span>
            </li>
          ))}
        </L>
      );
    }
  }
}

export function Markdown({ source, className = "" }: { source: string; className?: string }) {
  const blocks = parseMarkdown(source);
  if (!blocks.length) return <p className={`md muted ${className}`}>No description.</p>;
  return <div className={`md ${className}`}>{blocks.map(renderBlock)}</div>;
}

type Tool = { label: string; icon: string; apply: (sel: string) => { text: string; select?: [number, number] } };

const TOOLS: Tool[] = [
  { label: "Heading", icon: "H", apply: (s) => ({ text: `### ${s || "Heading"}` }) },
  { label: "Bold", icon: "B", apply: (s) => ({ text: `**${s || "bold"}**`, select: [2, 2 + (s || "bold").length] }) },
  { label: "Italic", icon: "I", apply: (s) => ({ text: `_${s || "italic"}_`, select: [1, 1 + (s || "italic").length] }) },
  { label: "Code", icon: "<>", apply: (s) => (s.includes("\n") ? { text: "```\n" + s + "\n```" } : { text: `\`${s || "code"}\`` }) },
  { label: "Link", icon: "🔗", apply: (s) => ({ text: `[${s || "text"}](https://)` }) },
  { label: "Quote", icon: "❝", apply: (s) => ({ text: (s || "quote").split("\n").map((l) => `> ${l}`).join("\n") }) },
  { label: "Bulleted list", icon: "•", apply: (s) => ({ text: (s || "item").split("\n").map((l) => `- ${l}`).join("\n") }) },
  { label: "Numbered list", icon: "1.", apply: (s) => ({ text: (s || "item").split("\n").map((l, k) => `${k + 1}. ${l}`).join("\n") }) },
  { label: "Task list", icon: "☑", apply: (s) => ({ text: (s || "task").split("\n").map((l) => `- [ ] ${l}`).join("\n") }) },
];

/** GitHub-style editor: Markdown source with a formatting toolbar and preview. */
export function MarkdownEditor({ value, onChange, rows = 10, label }: {
  value: string; onChange: (v: string) => void; rows?: number; label: string;
}) {
  const [tab, setTab] = useState<"write" | "preview">("write");
  const ref = useRef<HTMLTextAreaElement>(null);
  const apply = (tool: Tool) => {
    const ta = ref.current;
    if (!ta) return;
    const [a, b] = [ta.selectionStart, ta.selectionEnd];
    const sel = value.slice(a, b);
    const { text, select } = tool.apply(sel);
    // Block-level tools start on their own line.
    const block = ["Heading", "Quote", "Bulleted list", "Numbered list", "Task list"].includes(tool.label) || text.startsWith("```");
    const pre = block && a > 0 && value[a - 1] !== "\n" ? "\n" : "";
    const next = value.slice(0, a) + pre + text + value.slice(b);
    onChange(next);
    requestAnimationFrame(() => {
      ta.focus();
      const base = a + pre.length;
      if (select) ta.setSelectionRange(base + select[0], base + select[1]);
      else ta.setSelectionRange(base + text.length, base + text.length);
    });
  };
  return (
    <div className="md-editor">
      <div className="md-bar">
        <div className="md-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === "write"} className={tab === "write" ? "on" : ""} onClick={() => setTab("write")}>Write</button>
          <button type="button" role="tab" aria-selected={tab === "preview"} className={tab === "preview" ? "on" : ""} onClick={() => setTab("preview")}>Preview</button>
        </div>
        {tab === "write" && (
          <div className="md-tools" role="toolbar" aria-label="Formatting">
            {TOOLS.map((t) => (
              <button key={t.label} type="button" className="md-tool" title={t.label} aria-label={t.label} onClick={() => apply(t)}>
                <span className={t.label === "Bold" ? "b" : t.label === "Italic" ? "i" : ""}>{t.icon}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      {tab === "write" ? (
        <textarea ref={ref} className="md-input" rows={rows} value={value} onChange={(e) => onChange(e.target.value)}
          aria-label={label} spellCheck />
      ) : (
        <div className="md-preview"><Markdown source={value} /></div>
      )}
      <div className="md-foot tiny muted"><Icon name="check" size={11} /> Markdown, as on GitHub.</div>
    </div>
  );
}
