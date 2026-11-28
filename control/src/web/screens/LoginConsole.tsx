import { useEffect, useRef, useState } from "react";
import { Card, Empty, Icon } from "../components/ui";
import { href } from "../router";
import { actions, useStore } from "../store";

type Step = "idle" | "url" | "verifying" | "rc-prompt" | "done" | "declined";

interface Line { kind: "sys" | "out" | "in" | "ok" | "err"; text: string }

/**
 * Browser terminal attached (via the Podman exec API) to `claude auth login`
 * in the workbench. It is not a shell: the only input it sends is the login
 * code and the answers to Remote Control's first-run prompt.
 */
export function LoginConsole({ wb }: { wb: string }) {
  const w = useStore((s) => s.workbenches.find((x) => x.name === wb));
  const [step, setStep] = useState<Step>(w?.loggedIn ? "done" : "idle");
  const [lines, setLines] = useState<Line[]>([]);
  const [code, setCode] = useState("");
  const termRef = useRef<HTMLDivElement>(null);
  const say = (...l: Line[]) => setLines((x) => [...x, ...l]);

  useEffect(() => { termRef.current?.scrollTo({ top: termRef.current.scrollHeight }); }, [lines]);

  if (!w) return <div className="screen"><Empty>No workbench {wb}.</Empty></div>;
  if (w.mode !== "rc") return <div className="screen"><Empty>{wb} runs non-interactively and uses a setup-token; it has no login.</Empty></div>;

  const fakeUrl = "https://claude.ai/oauth/authorize?code=true&client_id=…&state=7Yq…";
  const codeOk = /^[A-Za-z0-9_#-]{20,}$/.test(code.trim());

  function start() {
    setLines([]);
    say({ kind: "sys", text: `podman exec wb-${wb}-rc claude auth login` },
        { kind: "out", text: "Opening a browser is not possible here. Visit this URL to log in:" },
        { kind: "out", text: fakeUrl },
        { kind: "out", text: "Paste code here if prompted >" });
    setStep("url");
  }

  function submitCode() {
    say({ kind: "in", text: "•".repeat(12) + " (code hidden)" });
    setCode("");
    setStep("verifying");
    setTimeout(() => {
      say({ kind: "ok", text: "Login successful. Logged in to claude.ai." },
          { kind: "sys", text: `podman exec -t wb-${wb}-rc tmux send-keys -t rc …` },
          { kind: "out", text: "Enable Remote Control for this environment? Sessions will appear in claude.ai/code and the Claude app. (y/n)" });
      setStep("rc-prompt");
    }, 1200);
  }

  function answer(yes: boolean) {
    say({ kind: "in", text: yes ? "y" : "n" });
    if (yes) {
      say({ kind: "ok", text: `Remote Control is running as “${wb}”.` });
      actions.completeLogin(wb);
      setStep("done");
    } else {
      say({ kind: "err", text: "Remote Control not enabled. The loop will ask again in 15 s." });
      setStep("declined");
    }
  }

  return (
    <div className="screen">
      <header className="screen-head">
        <a className="back" href={href({ name: "workbench", wb, tab: "overview" })}><Icon name="back" size={16} /> {wb}</a>
        <h1>Login console</h1>
        <p className="muted small">Logs this workbench in to claude.ai so Remote Control can start. The login stays in the workbench's home volume.</p>
      </header>

      <Card className="console-guard">
        <p className="small"><Icon name="shield" size={14} /> Not a shell. This console runs only <span className="mono">claude auth login</span> and answers Remote Control's first prompt. Nothing else can be typed into the workbench.</p>
      </Card>

      <div className="terminal" ref={termRef} role="log" aria-live="polite">
        {lines.length === 0 && <div className="t-line t-sys">wb-{wb}-rc · {w.loggedIn ? "logged in" : "not logged in"}</div>}
        {lines.map((l, i) => (
          <div key={i} className={`t-line t-${l.kind}`}>{l.kind === "sys" ? "$ " : l.kind === "in" ? "> " : ""}{l.text}</div>
        ))}
        {step === "verifying" && <div className="t-line t-out"><span className="live-dot" /> verifying…</div>}
      </div>

      {step === "idle" && (
        <div className="actions"><button className="btn primary" onClick={start}><Icon name="terminal" size={15} /> Start login</button></div>
      )}
      {step === "url" && (
        <div className="form">
          <ol className="steps small">
            <li>Open the login URL on this phone and approve.</li>
            <li>Copy the code claude.ai shows, paste it below.</li>
          </ol>
          <div className="row gap-s">
            <button className="btn" onClick={() => navigator.clipboard?.writeText(fakeUrl)}>Copy URL</button>
            <span className="muted tiny">(mockup: the URL isn't real)</span>
          </div>
          <label className="field">
            <span>Login code</span>
            <input className="mono" type="password" value={code} onChange={(e) => setCode(e.target.value)}
              placeholder="paste code" autoComplete="off" autoCapitalize="off" spellCheck={false} />
            <small className="muted">Sent to the login prompt only, never stored or logged by the control plane. Any 20+ characters work in the mockup.</small>
          </label>
          <div className="actions"><button className="btn primary" disabled={!codeOk} onClick={submitCode}>Send code</button></div>
        </div>
      )}
      {(step === "rc-prompt" || step === "declined") && (
        <div className="actions">
          <button className="btn" onClick={() => answer(false)}>No</button>
          <button className="btn primary" onClick={() => answer(true)}>Enable Remote Control</button>
        </div>
      )}
      {step === "done" && (
        <Card className="outcome ok">
          <p><Icon name="check" size={15} /> {wb} is logged in. Open the Claude app → Code to start a session in it.</p>
          <div className="actions">
            <button className="btn" onClick={start}>Log in again</button>
            <a className="btn primary" href={href({ name: "workbench", wb, tab: "overview" })}>Done</a>
          </div>
        </Card>
      )}
    </div>
  );
}
