/** Moment 04 — Settle. The document takes the room: byline, structural
 *  margin marks (facts of the run, never judgments of the content), the
 *  brief's prose with its citation chips, the sources grid the chips
 *  resolve into, and the deliberation behind it on request. Copy and
 *  Download hand over the same markdown the run dir keeps — per document:
 *  the brief and each exchange each carry their own pair, mirroring the
 *  one-file-per-document layout on disk. Listen reads the same document
 *  aloud, where the app has a voice: its words, without its citation
 *  numbers, code or tables. */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from "react";
import { color, font, radius } from "../theme.js";
import { useProjection, useReadAloud } from "@lloyal-labs/ui";
import { spokenOf } from "@lloyal-labs/ui/prose";
import {
  DEPTHS, SHAPES, isBareOrdinal, selectAnswer, selectAsk, selectUnanswered, selectUnsettled, selectCitations, selectDepth,
  selectDocId, selectExchanges, selectMarks, selectRail, selectRunShape, selectSettleProse,
  selectSourceNotes, selectTitle,
} from "../select.js";
import { Thinking, doc, spread } from "../parts/Shell.js";
import { Figures, FigureStrip } from "../parts/Figures.js";
import { InquiryRow } from "../parts/InquiryRow.js";
import { OutlineRail } from "../parts/OutlineRail.js";
import { Prose, StreamingProse } from "../parts/Prose.js";
import { QuestionTitle } from "../parts/QuestionTitle.js";
import { Sources } from "../parts/Sources.js";
import { nothingKept } from "../presentation.js";
import { UNSETTLED, answerText } from "../../protocol.js";

export function Settle(): ReactElement {
  const title = useProjection(selectTitle);
  const answer = useProjection(selectAnswer);
  const unanswered = useProjection(selectUnanswered);
  const unsettled = useProjection(selectUnsettled);
  const prose = useProjection(selectSettleProse);
  const citations = useProjection(selectCitations);
  const notes = useProjection(selectSourceNotes);
  const marks = useProjection(selectMarks);
  const shape = useProjection(selectRunShape);
  const depth = useProjection(selectDepth);
  const rail = useProjection(selectRail);
  const exchanges = useProjection(selectExchanges);
  const ask = useProjection(selectAsk);
  const [showThinking, setShowThinking] = useState(false);
  // Anchor-on-submit: when a follow-up appears (the harness echoes the query
  // the instant it accepts the submit), bring its block into view ONCE. No
  // scroll on body growth or answer arrival — a reader who moves away is
  // never yanked back.
  const askRef = useRef<HTMLElement>(null);
  const askQ = ask?.question ?? null;
  const prevAskQ = useRef<string | null>(null);
  useEffect(() => {
    if (askQ !== null && prevAskQ.current === null) {
      askRef.current?.scrollIntoView({ behavior: "instant", block: "start" });
    }
    prevAskQ.current = askQ;
  }, [askQ]);
  const [copied, setCopied] = useState<string | null>(null);
  const docId = useProjection(selectDocId);
  const aloud = useReadAloud();

  /** Listen, beside a document's Copy and Download: shown where the app has a voice, and Stop while it is this
   *  document being read. A citation's number is a chip on the page, not a word, so it is not read. */
  const listen = (place: string, body: string): ReactElement | null => {
    if (aloud.enabled !== true) return null;
    const id = `${docId ?? ""}:${place}`;
    const mine = aloud.reading === id;
    return (
      <button
        type="button" style={S.action} disabled={!aloud.available} aria-pressed={mine}
        title={mine && aloud.error ? aloud.error : undefined}
        onClick={() => (mine ? aloud.stop() : aloud.read(id, spokenOf(body, { omitLink: isBareOrdinal })))}
      >
        {mine ? (aloud.phase === "error" ? "Could not read" : "Stop") : "Listen"}
      </button>
    );
  };

  const ordinals = useMemo(
    () => new Map(citations.map((c) => [c.url, c.ordinal])),
    [citations],
  );
  const shapeTitle = SHAPES.find((s) => s.shape === shape)?.title;
  const depthTitle = DEPTHS.find((d) => d.depth === depth)?.title;

  // A served page on plain http has no `navigator.clipboard` — the hidden
  // textarea is the fallback that works everywhere the brief renders.
  const copy = (text: string, key: string): void => {
    const flash = (): void => {
      setCopied(key);
      setTimeout(() => setCopied(null), 2000);
    };
    const legacy = (): boolean => {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(flash, () => { if (legacy()) flash(); });
    } else if (legacy()) {
      flash();
    }
  };

  const download = (text: string, name: string): void => {
    const blob = new Blob([text], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "brief"}.md`;
    a.click();
    // Revoke only after the download has consumed the URL — a synchronous
    // revoke can cancel the navigation in some browsers.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  return (
    <div style={spread}>
    <div style={doc}>
      <QuestionTitle question={title} below={6} />
      <Figures />
      <p style={S.byline}>
        <span>{new Date().toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}</span>
        {shapeTitle && <span>{shapeTitle}</span>}
        {depthTitle && <span>{depthTitle}</span>}
        {citations.length > 0 && <span>{citations.length} sources</span>}
        <span style={{ flex: 1 }} />
        <button type="button" style={S.action} onClick={() => copy(answerText(answer?.body ?? "", unsettled), "a")}>{copied === "a" ? "Copied" : "Copy"}</button>
        <button type="button" style={S.action} onClick={() => download(answerText(answer?.body ?? "", unsettled), title)}>Download</button>
        {prose && listen("a", prose)}
      </p>
      {marks.length > 0 && (
        <div style={S.marks}>
          {marks.map((m) => <p key={m} style={S.mark}>{m}</p>)}
        </div>
      )}
      {answer?.thinking && (
        <button type="button" style={S.thinkToggle} onClick={() => setShowThinking((v) => !v)}>
          {showThinking ? "Hide the deliberation" : "How it got here"}
        </button>
      )}
      {showThinking && answer?.thinking && <p style={S.thinking}>{answer.thinking}</p>}
      {prose && unsettled && <p style={S.mark}>{UNSETTLED[unsettled]}</p>}
      {prose && <Prose markdown={prose} anchorPrefix="a" citations={ordinals} />}
      {answer === null && !ask && <p style={S.mark}>{nothingKept(unanswered)}</p>}
      <Sources citations={citations} notes={notes} />
      {exchanges.map((x, i) => (
        <section key={i} style={S.exchange}>
          <h2 id={`e${i}`} style={S.exchangeHead}>{x.question}</h2>
          <FigureStrip digests={x.attachments} />
          {x.body === null ? <p style={S.mark}>{nothingKept(x.unanswered)}</p> : (
            <>
              <p style={S.exchangeActions}>
                <button type="button" style={S.action} onClick={() => copy(x.body!, `e${i}`)}>{copied === `e${i}` ? "Copied" : "Copy"}</button>
                <button type="button" style={S.action} onClick={() => download(x.body!, x.question)}>Download</button>
                {listen(`e${i}`, x.body)}
              </p>
              <Prose markdown={x.body} anchorPrefix={`e${i}`} />
            </>
          )}
        </section>
      ))}
      {ask && (
        <section ref={askRef} style={S.exchange}>
          <h2 style={S.exchangeHead}>
            {ask.question}
            <Thinking> answering…</Thinking>
          </h2>
          <FigureStrip digests={ask.attachments} />
          {ask.inquiry && ask.inquiry.verb.kind !== "settled" && (
            <InquiryRow inquiry={ask.inquiry} closing={false} />
          )}
          {ask.body && (
            <>
              <StreamingProse markdown={ask.body} />
              <span className="fn-caret" />
            </>
          )}
        </section>
      )}
    </div>
    <OutlineRail entries={rail} />
    </div>
  );
}

const S: Record<string, CSSProperties> = {
  byline: {
    font: `12.5px ${font.ui}`, color: color.dim, margin: "0 0 18px",
    display: "flex", gap: 14, alignItems: "baseline",
  },
  action: {
    font: `600 12px ${font.ui}`, color: color.dim, background: color.card,
    border: `1px solid ${color.line}`, borderRadius: radius.control,
    padding: "4px 10px", cursor: "pointer",
  },
  marks: { margin: "0 0 16px", display: "flex", flexDirection: "column", gap: 5 },
  mark: {
    font: `12.5px/1.5 ${font.ui}`, color: color.wait, background: color.waitWash,
    border: "1px solid #EBDCAC", borderRadius: radius.card, padding: "7px 12px", margin: 0,
  },
  thinkToggle: {
    font: `600 12px ${font.ui}`, color: color.dim, background: "none", border: 0,
    padding: 0, cursor: "pointer", marginBottom: 10,
  },
  thinking: {
    font: `12.5px/1.6 ${font.ui}`, color: color.dim, whiteSpace: "pre-wrap",
    borderLeft: `2px solid ${color.line}`, padding: "2px 0 2px 12px", margin: "0 0 18px",
  },
  exchange: { borderTop: `1px solid ${color.line}`, margin: "26px 0 0", paddingTop: 18 },
  exchangeActions: { display: "flex", gap: 8, margin: "-6px 0 12px" },
  exchangeHead: {
    font: `italic 600 16px/1.4 ${font.ui}`, letterSpacing: "-.008em", margin: "0 0 10px",
    whiteSpace: "pre-wrap", overflowWrap: "anywhere",
  },
};
