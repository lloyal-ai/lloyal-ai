/**
 * what the view makes of a meeting's own events. A call rings from the moment the
 * meeting opens until its agent has picked up, and the meeting is what says so. Pure: the real fold and selector.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { reduce, initialState, type AppState } from "../../src/ui/state.js";
import type { WorkflowEvent } from "../../src/protocol.js";
import { selectMeeting } from "../../src/ui/select.js";

const fold = (events: WorkflowEvent[]): AppState => events.reduce(reduce, initialState);
const agentIs = (doing: string): WorkflowEvent => ({ type: "meeting:participant", participant: "agent", doing }) as WorkflowEvent;
const OPEN: WorkflowEvent = { type: "meeting:open" };

test("a call rings while the meeting says its agent is joining, and stops the moment it says anything else of it", () => {
  const ringing = selectMeeting(fold([OPEN, agentIs("joining")]));
  assert.equal(ringing?.agent, "joining");
  assert.equal(ringing?.ringing, true);
  // It has picked up: its first words are sounding.
  assert.equal(selectMeeting(fold([OPEN, agentIs("joining"), agentIs("speaking")]))?.ringing, false);
  // Or its first turn ended with nothing said: the call is on all the same.
  assert.equal(selectMeeting(fold([OPEN, agentIs("joining"), agentIs("listening")]))?.ringing, false);
});

test("a meeting that says nothing of joining does not ring: only the meeting's word starts a ring, and only its word ends one", () => {
  assert.equal(selectMeeting(fold([OPEN]))?.ringing, false);
  assert.equal(selectMeeting(fold([OPEN, agentIs("thinking")]))?.ringing, false);
});

test("a meeting that has closed has nothing left to ring", () => {
  assert.equal(selectMeeting(fold([OPEN, agentIs("joining"), { type: "meeting:closed" }])), null);
});

test("the call shows whether its agent thinks before answering, as the meeting last said", () => {
  assert.equal(selectMeeting(fold([OPEN]))?.thinking, false);
  assert.equal(selectMeeting(fold([OPEN, { type: "meeting:thinking", on: true, offered: true }]))?.thinking, true);
  assert.equal(selectMeeting(fold([OPEN, { type: "meeting:thinking", on: true, offered: true }, { type: "meeting:thinking", on: false, offered: true }]))?.thinking, false);
});

test("thinking is offered only once the meeting says the model can, and never for one that cannot", () => {
  assert.equal(selectMeeting(fold([OPEN]))?.thinkingOffered, false, "nothing is offered before the meeting has said");
  assert.equal(selectMeeting(fold([OPEN, { type: "meeting:thinking", on: false, offered: true }]))?.thinkingOffered, true);
  assert.equal(selectMeeting(fold([OPEN, { type: "meeting:thinking", on: false, offered: false }]))?.thinkingOffered, false);
});

test("the agent that talks is shown turn by turn: what it reasoned when it reasoned, what it said, each call it made, and whether it was cut", () => {
  const events = [
    OPEN,
    { type: "agent:spawn", agentId: 7, key: "turn-1" },
    { type: "meeting:turn", agentId: 7, thinks: true, said: "", ended: null },
    { type: "agent:produce", agentId: 7, text: "They want a lookup.", tokenCount: 5 },
    { type: "agent:produce", agentId: 7, text: "</think>\n\nI'll check.", tokenCount: 9 },
    { type: "meeting:turn", agentId: 7, thinks: true, said: "I'll check.", ended: null },
    { type: "agent:tool_call", agentId: 7, tool: "create_task", args: JSON.stringify({ tasks: [{ task: "Find it" }] }) },
    { type: "meeting:turn", agentId: 7, thinks: true, said: "I'll check.", ended: "kept" },
    { type: "agent:spawn", agentId: 8, key: "turn-2" },
    { type: "meeting:turn", agentId: 8, thinks: false, said: "", ended: null },
    { type: "agent:produce", agentId: 8, text: "Hello there, nice", tokenCount: 4 },
    { type: "meeting:turn", agentId: 8, thinks: false, said: "Hello there,", ended: "cut" },
  ] as unknown as WorkflowEvent[];
  const turns = selectMeeting(fold(events))?.turns ?? [];
  assert.equal(turns.length, 2);
  assert.equal(turns[0]?.thought, "They want a lookup.");
  assert.equal(turns[0]?.said, "I'll check.");
  assert.equal(turns[0]?.calls.length, 1, "its call to start a task");
  assert.equal(turns[0]?.ended, "kept");
  assert.equal(turns[1]?.thought, null, "a turn that answered at once reasoned nothing");
  assert.equal(turns[1]?.said, "Hello there,");
  assert.equal(turns[1]?.ended, "cut");
});
