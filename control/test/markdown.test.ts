import { describe, expect, it } from "vitest";
import { parseInline, parseMarkdown } from "../src/web/markdown";

describe("markdown", () => {
  it("parses the GitHub basics", () => {
    const b = parseMarkdown("## Goal\n\nSome **bold** and `code`.\n\n- [ ] todo\n- [x] done\n\n1. one\n2. two\n\n> quote\n\n```ts\nconst a = 1;\n```\n\n---");
    expect(b.map((x) => x.t)).toEqual(["h", "p", "list", "list", "quote", "code", "hr"]);
    expect(b[2]).toMatchObject({ t: "list", ordered: false, items: [{ task: true, done: false }, { task: true, done: true }] });
    expect(b[5]).toMatchObject({ t: "code", lang: "ts", v: "const a = 1;" });
  });

  it("only links safe URLs", () => {
    expect(parseInline("[x](https://a.example)")[0]).toMatchObject({ t: "link", href: "https://a.example" });
    expect(parseInline("[x](javascript:alert(1))")[0]).toMatchObject({ t: "text" });
    expect(parseInline("see https://a.example/x.")[1]).toMatchObject({ t: "link", href: "https://a.example/x" });
  });

  it("treats HTML as text", () => {
    const b = parseMarkdown("<img src=x onerror=alert(1)>");
    expect(b).toEqual([{ t: "p", c: [{ t: "text", v: "<img src=x onerror=alert(1)>" }] }]);
  });
});
