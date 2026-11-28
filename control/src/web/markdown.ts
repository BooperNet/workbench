// A small GitHub-flavoured Markdown subset, parsed into blocks that the
// Markdown component renders as React elements. No HTML is ever passed
// through, so agent-written issue bodies are safe to render.

export type Inline =
  | { t: "text"; v: string }
  | { t: "code"; v: string }
  | { t: "strong"; c: Inline[] }
  | { t: "em"; c: Inline[] }
  | { t: "del"; c: Inline[] }
  | { t: "link"; href: string; c: Inline[] };

export type Block =
  | { t: "h"; level: number; c: Inline[] }
  | { t: "p"; c: Inline[] }
  | { t: "code"; lang: string; v: string }
  | { t: "quote"; c: Block[] }
  | { t: "list"; ordered: boolean; items: { task?: boolean; done?: boolean; c: Inline[] }[] }
  | { t: "hr" };

const SAFE_URL = /^(https?:\/\/|mailto:|#)/i;

export function parseInline(s: string): Inline[] {
  const out: Inline[] = [];
  let i = 0;
  let text = "";
  const flush = () => { if (text) { out.push({ t: "text", v: text }); text = ""; } };
  while (i < s.length) {
    const rest = s.slice(i);
    let m: RegExpMatchArray | null;
    if (rest[0] === "\\" && rest.length > 1) { text += rest[1]; i += 2; continue; }
    if ((m = rest.match(/^`([^`]+)`/))) { flush(); out.push({ t: "code", v: m[1]! }); i += m[0].length; continue; }
    if ((m = rest.match(/^\*\*(.+?)\*\*/)) || (m = rest.match(/^__(.+?)__/))) { flush(); out.push({ t: "strong", c: parseInline(m[1]!) }); i += m[0].length; continue; }
    if ((m = rest.match(/^~~(.+?)~~/))) { flush(); out.push({ t: "del", c: parseInline(m[1]!) }); i += m[0].length; continue; }
    if ((m = rest.match(/^\*([^*\s][^*]*?)\*/)) || (m = rest.match(/^_([^_\s][^_]*?)_(?![A-Za-z0-9])/))) { flush(); out.push({ t: "em", c: parseInline(m[1]!) }); i += m[0].length; continue; }
    if ((m = rest.match(/^\[([^\]]+)\]\(([^)\s]+)\)/))) {
      flush();
      if (SAFE_URL.test(m[2]!)) out.push({ t: "link", href: m[2]!, c: parseInline(m[1]!) });
      else out.push({ t: "text", v: m[0] }); // unsafe scheme: show as text
      i += m[0].length; continue;
    }
    if ((m = rest.match(/^https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/))) { flush(); out.push({ t: "link", href: m[0], c: [{ t: "text", v: m[0] }] }); i += m[0].length; continue; }
    text += rest[0];
    i += 1;
  }
  flush();
  return out;
}

const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

export function parseMarkdown(md: string): Block[] {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) { i++; continue; }
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^```\s*([\w-]*)\s*$/))) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i]!)) body.push(lines[i++]!);
      i++;
      blocks.push({ t: "code", lang: m[1] ?? "", v: body.join("\n") });
      continue;
    }
    if ((m = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/))) { blocks.push({ t: "h", level: m[1]!.length, c: parseInline(m[2]!) }); i++; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { blocks.push({ t: "hr" }); i++; continue; }
    if (/^>\s?/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!)) body.push(lines[i++]!.replace(/^>\s?/, ""));
      blocks.push({ t: "quote", c: parseMarkdown(body.join("\n")) });
      continue;
    }
    if ((m = line.match(LIST_ITEM))) {
      const ordered = /\d/.test(m[2]!);
      const items: { task?: boolean; done?: boolean; c: Inline[] }[] = [];
      while (i < lines.length && (m = lines[i]!.match(LIST_ITEM)) && /\d/.test(m[2]!) === ordered) {
        const task = m[3]!.match(/^\[([ xX])\]\s+(.*)$/);
        items.push(task ? { task: true, done: task[1] !== " ", c: parseInline(task[2]!) } : { c: parseInline(m[3]!) });
        i++;
      }
      blocks.push({ t: "list", ordered, items });
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !/^(#{1,6}\s|```|>|\s*([-*+]|\d+[.)])\s)/.test(lines[i]!)) para.push(lines[i++]!.trim());
    blocks.push({ t: "p", c: parseInline(para.join(" ")) });
  }
  return blocks;
}
