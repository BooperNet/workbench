import { useState } from "react";
import type { AgentRequest } from "../../shared/types";
import { Card, Icon, Untrusted } from "./ui";
import { relTime, runRef } from "../format";
import { href } from "../router";
import { actions, useStore } from "../store";

/**
 * The question and its options are the agent's text, so picking an option and
 * sending it are separate steps, and the buttons only hold our own words.
 */
export function QuestionCard({ r }: { r: Extract<AgentRequest, { kind: "question" }> }) {
  const run = useStore((s) => s.runs.find((x) => x.id === r.runId && x.workbench === r.workbench));
  const [pick, setPick] = useState<number | "own">();
  const [text, setText] = useState("");
  const own = pick === "own";
  const words = text.trim();
  return (
    <Card className="request">
      <div className="row between">
        <div className="row gap-s muted small"><Icon name="alert" size={15} /> Question</div>
        <span className="muted small">{relTime(r.created)}</span>
      </div>
      <div className="row gap-s wrap small">
        <a className="chip" href={href({ name: "workbench", wb: r.workbench, tab: "overview" })}><Icon name="bench" size={13} /> {r.workbench}</a>
        {run && <a className="chip" href={href({ name: "run", id: run.id })}>run {run.id} · {runRef(run)}</a>}
      </div>
      <Untrusted label="Agent's question">{r.question}</Untrusted>
      {r.reason && <Untrusted label="Context">{r.reason}</Untrusted>}
      <fieldset className="question-options">
        <legend className="small muted">Answers suggested by the agent (untrusted)</legend>
        {r.options.map((o, i) => (
          <label key={i}><input type="radio" name={r.id} checked={pick === i} onChange={() => setPick(i)} /><span>{o}</span></label>
        ))}
        <label><input type="radio" name={r.id} checked={own} onChange={() => setPick("own")} /><span><em>Write your own answer</em></span></label>
      </fieldset>
      {pick !== undefined && (
        <label className="field">
          <span>{own ? "Your answer" : "Comment (optional)"}</span>
          <textarea rows={2} maxLength={1000} value={text} onChange={(e) => setText(e.target.value)} />
        </label>
      )}
      <div className="actions">
        <button className="btn" onClick={() => actions.decide(r.id, { approve: false })}>Dismiss</button>
        <button className="btn primary" disabled={pick === undefined || (own && !words)} onClick={() => {
          actions.decide(r.id, own ? { approve: true, answer: words }
            : { approve: true, option: pick as number, note: words || undefined });
        }}>Send answer</button>
      </div>
      <p className="fine">An answer never gives the agent access to anything, whatever the question says. Don't include secrets.</p>
    </Card>
  );
}


