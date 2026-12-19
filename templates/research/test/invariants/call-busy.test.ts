/**
 * When a call can start. Call waits while the run holds the session: a run in flight, and a plan waiting for the
 * reader's yes, whose countdown starts a run on its own and would end a call begun beneath it. Pure: the real fold
 * and selector.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { reduce, initialState, type AppState } from "../../src/ui/state.js";
import type { WorkflowEvent } from "../../src/protocol.js";
import { selectBusy } from "../../src/ui/select.js";

const fold = (events: WorkflowEvent[], from: AppState = initialState): AppState => events.reduce(reduce, from);
const A = "2026-12-18T10-00-00-000";

/** A brief under A whose plan the planner has returned. */
const planned = (): AppState =>
  fold([
    { type: "query", docId: A, query: "Q", warm: false } as WorkflowEvent,
    { type: "plan:start", query: "Q", mode: "flat" } as WorkflowEvent,
    { type: "plan", intent: "research", tasks: [{ description: "a" }, { description: "b" }], clarifyQuestions: [], tokenCount: 1, timeMs: 1 } as WorkflowEvent,
  ]);

test("a plan waiting for the reader's yes holds the session: a call waits, wherever the canvas is", () => {
  const reviewing = fold([{ type: "ui:plan_review", revision: 1 } as WorkflowEvent], planned());
  assert.equal(selectBusy(reviewing), true);
  // The reader has opened the picker beneath it: the plan still waits, and its countdown with it.
  assert.equal(selectBusy(fold([{ type: "doc:active", docId: null } as WorkflowEvent], reviewing)), true);
});

test("a plan withdrawn leaves the session free; a question waiting for its answer starts nothing on its own", () => {
  const reviewing = fold([{ type: "ui:plan_review", revision: 1 } as WorkflowEvent], planned());
  assert.equal(selectBusy(fold([{ type: "run:aborted" } as WorkflowEvent], reviewing)), false);
  assert.equal(selectBusy(fold([{ type: "ui:clarify", revision: 1 } as WorkflowEvent], planned())), false);
});

test("a run in flight holds the session; nothing at all leaves it free", () => {
  assert.equal(selectBusy(fold([{ type: "research:start", agentCount: 2, mode: "flat", reports: null } as WorkflowEvent], planned())), true);
  assert.equal(selectBusy(initialState), false);
});
