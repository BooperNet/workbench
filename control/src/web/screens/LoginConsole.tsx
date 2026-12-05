import { useCallback, useEffect, useState } from "react";
import { Card, Empty, Icon, Section, Untrusted } from "../components/ui";
import { href } from "../router";
import { actions, useStore } from "../store";

type Step = "idle" | "starting" | "url" | "verifying" | "done";

/** Keys for Remote Control's first-run prompts; the server allows these only. */
const KEYS: { key: string; label: string }[] = [
  { key: "Enter", label: "Enter" }, { key: "y", label: "y" }, { key: "n", label: "n" },
  { key: "1", label: "1" }, { key: "2", label: "2" }, { key: "Up", label: "↑" }, { key: "Down", label: "↓" },
  { key: "Escape", label: "Esc" },
];

/**
 * Logs an interactive workbench in to claude.ai. Not a terminal: the server
 * runs only `claude auth login` in the workbench, shows its link only if it
 * is claude.ai's, and sends nothing but the pasted code. Remote Control's
 * screen is shown as untrusted text, answered with a few fixed keys.
 */
export function LoginConsole({ wb }: { wb: string }) {
  const w = useStore((s) => s.workbenches.find((x) => x.name === wb));
  const [step, setStep] = useState<Step>("idle");
  const [url, setUrl] = useState("");
  const [code, setCode] = useState("");
  const [screen, setScreen] = useState<string>();

  const look = useCallback(async () => {
    const r = await actions.consoleScreen(wb);
    if (r) setScreen(r.screen);
  }, [wb]);

  // Remote Control's screen, while the workbench runs: refreshed every few seconds.
  const running = !!w && w.mode === "interactive" && w.state !== "stopped";
  useEffect(() => {
    if (!running) return;
    void look();
    const t = setInterval(() => void look(), 5000);
    return () => clearInterval(t);
  }, [running, look]);
  useEffect(() => () => actions.cancelLogin(wb), [wb]);

  if (!w) return <div className="screen"><Empty>No workbench {wb}.</Empty></div>;
  if (w.mode !== "interactive") return <div className="screen"><Empty>{wb} is headless and uses the stored token; it has no login.</Empty></div>;

  const codeOk = /^[A-Za-z0-9_#.~-]{10,1024}$/.test(code.trim());

  async function start() {
    setStep("starting");
    const u = await actions.startLogin(wb);
    if (u) { setUrl(u); setStep("url"); } else setStep("idle");
  }

  async function send() {
    setStep("verifying");
    const ok = await actions.submitLogin(wb, code.trim());
    setCode("");
    setStep(ok ? "done" : "idle");
    void look();
  }

  return (
    <div className="screen">
      <header className="screen-head">
        <a className="back" href={href({ name: "workbench", wb, tab: "overview" })}><Icon name="back" size={16} /> {wb}</a>
        <h1>Login console</h1>
        <p className="muted small">Logs this workbench in to claude.ai so Remote Control can start. The login stays in the workbench's home volume.</p>
      </header>

      <Card className="console-guard">
        <p className="small"><Icon name="shield" size={14} /> Not a shell. This runs only <span className="mono">claude auth login</span> in the workbench, and answers Remote Control's prompts with the keys below. Nothing else can be typed into it.</p>
      </Card>

      {!running && <Empty>{wb} isn't running. Start it from its settings first.</Empty>}

      {running && (step === "idle" || step === "starting") && (
        <Card>
          <p className="small">{w.loggedIn ? <><Icon name="check" size={14} /> Logged in to claude.ai.</> : "Not logged in yet."}</p>
          <div className="actions">
            <button className="btn primary" disabled={step === "starting"} onClick={() => void start()}>
              <Icon name="key" size={15} /> {step === "starting" ? "Starting…" : w.loggedIn ? "Log in again" : "Log in"}
            </button>
          </div>
        </Card>
      )}

      {step === "url" && (
        <div className="form">
          <ol className="steps small">
            <li>Open the claude.ai link, sign in and approve.</li>
            <li>Copy the code claude.ai shows, and paste it here.</li>
          </ol>
          <div className="row gap-s wrap">
            <a className="btn primary" href={url} target="_blank" rel="noopener noreferrer"><Icon name="external" size={15} /> Open claude.ai</a>
            <button type="button" className="btn" onClick={() => void navigator.clipboard?.writeText(url)}>Copy link</button>
          </div>
          <small className="muted mono ellipsis">{new URL(url).origin}{new URL(url).pathname}</small>
          <label className="field">
            <span>Login code</span>
            <input className="mono" type="password" value={code} onChange={(e) => setCode(e.target.value)}
              placeholder="paste code" autoComplete="off" autoCapitalize="off" spellCheck={false} />
            <small className="muted">Sent to the login command only. The control plane doesn't store or log it.</small>
          </label>
          <div className="actions">
            <button type="button" className="btn" onClick={() => { actions.cancelLogin(wb); setStep("idle"); }}>Cancel</button>
            <button type="button" className="btn primary" disabled={!codeOk} onClick={() => void send()}>Send code</button>
          </div>
        </div>
      )}

      {step === "verifying" && <Card><p className="small"><span className="live-dot" /> Checking the login…</p></Card>}

      {step === "done" && (
        <Card className="outcome ok">
          <p><Icon name="check" size={15} /> {wb} is logged in. Remote Control starts within 15 seconds. If it asks something below, answer it there.</p>
        </Card>
      )}

      {running && (
        <Section title="Remote Control" action={<button type="button" className="link" onClick={() => void look()}>Refresh</button>}>
          {screen !== undefined
            ? <Untrusted label="Its screen (written by the workbench)">{screen || "(empty)"}</Untrusted>
            : <p className="muted small">Loading…</p>}
          <div className="row gap-s wrap">
            {KEYS.map((k) => (
              <button key={k.key} type="button" className="btn mono"
                onClick={() => { void actions.consoleKey(wb, k.key).then(() => setTimeout(() => void look(), 800)); }}>{k.label}</button>
            ))}
          </div>
          <p className="fine">When it says it's waiting for sessions, open the Claude app → Code: the environment is named {wb}.</p>
        </Section>
      )}
    </div>
  );
}
