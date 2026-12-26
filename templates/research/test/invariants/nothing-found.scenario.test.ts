/**
 * A brief that ran to its end and found nothing. The writer's word for it is one — `answer: null`, whichever
 * path produced nothing — and everything downstream keeps to it: nothing joins the trunk, nothing is written,
 * a cold brief's folder is released and a settled one is left as it was, and the reader is told where the
 * answer would have been.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { runHarness, warmDeltas, writeReportFixture, docIdOfQuery, dirs } from "./harness.js";
import { reduce, initialState } from "../../src/ui/state.js";
import { selectAnswer, selectExchanges, selectUnanswered } from "../../src/ui/select.js";
import { NO_ROOM, NOTHING_KEPT, nothingKept } from "../../src/ui/presentation.js";

const SAVED = "2026-01-01T00-00-00-000";

test("a cold direct ask whose agent says nothing: the answer is null, nothing is committed, and the folder goes", async () => {
  const run = await runHarness({
    utterances: [{ text: "", kind: "text" }],
    script: [
      { send: { type: "submit_query", query: "Q?", mode: "flat", skipPlanner: true } },
      { on: (ev) => ev.type === "complete" },
    ],
  });
  const answer = run.events.find((e) => e.type === "answer") as { text: string | null };
  assert.equal(answer.text, null, "an answer with no text is no answer");
  assert.equal(warmDeltas(run.trace).length, 0, "nothing joined the trunk");
  assert.deepEqual(dirs(run.outputDir), [], "a brief that settled nothing keeps no folder");
  const s = run.events.reduce(reduce, initialState);
  const doc = s.documents.get(docIdOfQuery(run.events))!;
  assert.equal(doc.phase, "done");
  assert.equal(selectAnswer(s), null, "the view has nothing to show, and says so where the answer would be");
});

test("a follow-up into a settled brief that finds nothing: the exchange has no body, and the brief on disk is untouched", async () => {
  const run = await runHarness({
    setup: (dir) => writeReportFixture(dir, SAVED, "Saved brief", "The saved body."),
    utterances: [{ text: "", kind: "text" }],
    script: [
      { send: { type: "open_doc", docId: SAVED } },
      { on: (ev) => ev.type === "doc:active", send: { type: "submit_query", query: "And then?", mode: "flat", skipPlanner: true } },
      { on: (ev) => ev.type === "complete" },
    ],
  });
  const answer = run.events.find((e) => e.type === "answer") as { text: string | null };
  assert.equal(answer.text, null);
  assert.deepEqual(fs.readdirSync(path.join(run.outputDir, SAVED)).sort(), ["report.json", "report.md"], "no exchange was written");
  const s = run.events.reduce(reduce, initialState);
  assert.deepEqual(selectExchanges(s), [{ question: "And then?", body: null, attachments: [] }], "the reader's question stands, with nothing beneath it");
  assert.equal(s.documents.get(SAVED)!.ask, null, "the ask is over");
});

test("a direct ask after a no-result brief becomes its first report, with the same question on the canvas and disk", async () => {
  const run = await runHarness({
    utterances: [{ text: "", kind: "text" }, { text: "Findings for the new question.", kind: "text" }],
    script: [
      { send: { type: "submit_query", query: "Nothing here?", mode: "flat", skipPlanner: true } },
      { on: (ev) => ev.type === "complete", send: { type: "submit_query", query: "Try this instead?", mode: "flat", skipPlanner: true } },
      { on: (ev) => ev.type === "complete" },
    ],
  });
  const id = docIdOfQuery(run.events, 1);
  assert.equal(id, docIdOfQuery(run.events), "the ask keeps the document on the canvas");
  const doc = run.events.reduce(reduce, initialState).documents.get(id)!;
  const record = JSON.parse(fs.readFileSync(path.join(run.outputDir, id, "report.json"), "utf8"));
  assert.equal(doc.query, "Try this instead?");
  assert.equal(doc.query, record.query, "reopening must not change the question above the answer");
  assert.equal(doc.answer, record.answer);
  assert.equal(doc.ask, null);
  assert.deepEqual(doc.exchanges, [], "the first report is not a follow-up exchange");
  assert.equal(fs.readdirSync(path.join(run.outputDir, id)).some((name) => name.startsWith("exchange-")), false);
});

test("a follow-up into a brief too full for an agent to start says so, not that the sources found nothing", async () => {
  const run = await runHarness({
    setup: (dir) => writeReportFixture(dir, SAVED, "Saved brief", "The saved body."),
    // Less free than the effort's working reserve: the pool refuses to start the agent. Keep the reading
    // near full across the warm trunk rebuild, which re-books the mock context's cells.
    instrument: (c) => {
      const nearFull = () => ({ nCtx: c.nCtx, cellsUsed: c.nCtx - 4_000, remaining: 4_000 });
      c.cellsUsed = c.nCtx - 4_000;
      c._storeKvPressure = nearFull;
    },
    script: [
      { send: { type: "open_doc", docId: SAVED } },
      { on: (ev) => ev.type === "doc:active", send: { type: "submit_query", query: "And then?", mode: "flat", skipPlanner: true } },
      { on: (ev) => ev.type === "complete" },
    ],
  });
  const answer = run.events.find((e) => e.type === "answer") as { text: string | null; unanswered?: string };
  assert.equal(answer.text, null);
  assert.equal(answer.unanswered, "no_room", "the run says why it is empty");
  const s = run.events.reduce(reduce, initialState);
  assert.deepEqual(selectExchanges(s), [{ question: "And then?", body: null, attachments: [], unanswered: "no_room" }]);
  assert.equal(nothingKept(selectExchanges(s)[0].unanswered), NO_ROOM);
});

test("a cold brief too full for an agent to start says so where the answer would be", async () => {
  const run = await runHarness({
    instrument: (c) => { c.cellsUsed = c.nCtx - 4_000; },
    script: [
      { send: { type: "submit_query", query: "Q?", mode: "flat", skipPlanner: true } },
      { on: (ev) => ev.type === "complete" },
    ],
  });
  const answer = run.events.find((e) => e.type === "answer") as { text: string | null; unanswered?: string };
  assert.equal(answer.unanswered, "no_room");
  const s = run.events.reduce(reduce, initialState);
  assert.equal(nothingKept(s.documents.get(docIdOfQuery(run.events))!.unanswered), NO_ROOM);
  assert.equal(nothingKept(selectUnanswered(s)), NO_ROOM, "the canvas reads it off the brief it shows");
});

test("an empty run whose agents ran says the sources found nothing, as before", () => {
  assert.equal(nothingKept(null), NOTHING_KEPT);
  assert.equal(nothingKept(undefined), NOTHING_KEPT);
});
