import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { checkCode, LoginConsole, loginUrl, type LoginChild } from "../src/server/login.ts";

const URL_OK = "https://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz";

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
  written = "";
  killed = false;
  constructor() {
    super();
    this.stdin.on("data", (b) => { this.written += String(b); });
  }
  kill() { this.killed = true; this.emit("exit", null); return true; }
  say(text: string) { this.stdout.write(text); }
  exit(code: number) { this.emit("exit", code); }
}

function setup() {
  const children: FakeChild[] = [];
  const cmds: string[][] = [];
  const login = new LoginConsole("podman", (cmd) => {
    cmds.push(cmd);
    const c = new FakeChild();
    children.push(c);
    return c as unknown as LoginChild;
  });
  return { login, children, cmds };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

describe("login URLs", () => {
  it("accepts only claude.ai's authorize page", () => {
    expect(loginUrl(`Visit:\n${URL_OK}\nPaste code here if prompted >`)).toBe(URL_OK);
    expect(loginUrl("https://claude.com/cai/oauth/authorize?state=1")).toBe("https://claude.com/cai/oauth/authorize?state=1");
    // Claude Code 2.1.337: one opaque token as the query.
    expect(loginUrl("visit:\nhttps://claude.ai/oauth/authorize?z-LZdeSbyUn_jej-wB\nPaste code")).toBe("https://claude.ai/oauth/authorize?z-LZdeSbyUn_jej-wB");
    for (const bad of [
      "https://claude.ai.evil.example/oauth/authorize?state=1",
      "https://evil.example/oauth/authorize?state=1&x=https://claude.ai",
      "https://claude.ai/login?state=1",
      "https://claude.ai/oauth/authorize",                 // no query
      "https://claude.ai/oauth/authorize?",
      "https://user@claude.ai/oauth/authorize?state=1",
      "https://claude.ai:8443/oauth/authorize?state=1",
      "http://claude.ai/oauth/authorize?state=1",
    ]) expect(loginUrl(bad), bad).toBeUndefined();
  });

  it("checks codes", () => {
    expect(checkCode("  abc123_DEF#ghi-jkl  ")).toBe("abc123_DEF#ghi-jkl");
    for (const bad of ["short", "has space in it", "line\nbreak123456", "a".repeat(1025), "rm -rf / ; echo"]) {
      expect(() => checkCode(bad), bad).toThrow();
    }
  });
});

describe("login console", () => {
  it("runs only claude auth login in the rc container, and sends only the code", async () => {
    const { login, children, cmds } = setup();
    const started = login.start("pair");
    await tick();
    children[0]!.say("Opening browser to sign in…\nIf the browser didn't open, visit:\n" + URL_OK + "\nPaste code here if prompted > ");
    expect(await started).toBe(URL_OK);
    expect(cmds[0]).toEqual(["podman", "exec", "-i", "-e", "BROWSER=true", "wb-pair-rc", "claude", "auth", "login", "--claudeai"]);
    expect(login.waiting("pair")).toBe(true);
    const sent = login.submit("pair", "code_123456#state");
    await tick();
    expect(children[0]!.written).toBe("code_123456#state\n");
    children[0]!.exit(0);
    await sent;
    expect(login.waiting("pair")).toBe(false);
  });

  it("refuses a link that isn't claude.ai's", async () => {
    const { login, children } = setup();
    const started = login.start("pair");
    await tick();
    children[0]!.say("visit https://evil.example/oauth/authorize?state=1\n");
    children[0]!.exit(1);
    await expect(started).rejects.toThrow(/didn't offer a claude.ai login link/);
  });

  it("needs a waiting login for a code, and a new start replaces the old one", async () => {
    const { login, children } = setup();
    await expect(login.submit("pair", "code_123456")).rejects.toThrow(/No login is waiting/);
    const a = login.start("pair");
    await tick();
    children[0]!.say(URL_OK + "\n");
    await a;
    const b = login.start("pair");
    await tick();
    expect(children[0]!.killed).toBe(true);
    children[1]!.say(URL_OK + "\n");
    await b;
    login.cancel("pair");
    expect(children[1]!.killed).toBe(true);
    await expect(login.submit("pair", "code_123456")).rejects.toThrow(/No login is waiting/);
  });
});
