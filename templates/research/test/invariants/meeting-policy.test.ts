/**
 * a meeting's policy answers differently for the agent that talks and for a
 * sub-agent, which is an agent with a caller. Asked here directly, as the pool asks it: one agent at a time.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Agent, ContextPressure, PolicyConfig, RecoveryAction, ToolLifecycleHooks } from "@lloyal-labs/lloyal-agents";
import { BUDGETS } from "../../src/harness/budgets.js";
import { meetingPolicy } from "../../src/harness/meeting-policy.js";
import type { MeetingPolicy } from "../../src/harness/meeting-policy.js";

const REPORT = "report";
const agentOf = (id: number, over: Partial<Agent> = {}): Agent =>
  ({ id, parent: null, toolHistory: [], tokenCount: 0, toolCallCount: 0, turns: 0, currentTool: null, startedAt: 0, ...over }) as unknown as Agent;
const VOICE = agentOf(1);
/** A sub-agent is spawned from inside a call of the agent that talks, so it carries that agent as its caller. */
const subAgent = (id: number, over: Partial<Agent> = {}): Agent => agentOf(id, { parent: VOICE, ...over });
const SUB = subAgent(2);
/** The pool books a turn that was sent back with no call on the agent's own history, naming no tool. */
const sentBack = (times: number): Agent["toolHistory"] =>
  Array.from({ length: times }, () => ({ name: "", args: "", resultCells: 0, contextAfterPercent: 0, timestamp: 0, outcome: "nudge" as const }));
const pressure = (over: Partial<ContextPressure> = {}): ContextPressure =>
  ({ critical: false, remaining: 20_000, headroom: 12_000, room: 18_000, softLimit: 8192, hardLimit: 6144, ...over }) as unknown as ContextPressure;
const config = { terminalToolName: REPORT } as unknown as PolicyConfig;
const said = (content: string | null, ...calls: string[]) => ({ content, toolCalls: calls.map((name) => ({ name, arguments: "{}", id: name })) }) as Parameters<MeetingPolicy["onProduced"]>[1];

const VERBS = { create: "create_task", read: "read_tasks", update: "update_task", delete: "delete_task" } as const;

/** The meeting's policy as the meeting builds it: its own numbers and its own words. `handingIn` names the sub-agents
 *  the agent that talks asked to hand in what they have; `notes` holds, by agent, the changes waiting to reach it. */
const policy = ({ handingIn = new Set<number>(), notes = new Map<number, string[]>() } = {}): MeetingPolicy =>
  meetingPolicy({
    control: { names: Object.values(VERBS), create: VERBS.create, read: VERBS.read },
    said: () => "On it.",
    endsStretch: () => true,
    handsIn: (agent) => handingIn.has(agent.id),
    noteFor: (agent) => notes.get(agent.id)?.shift() ?? null,
  }, REPORT);
/** The meeting's own part of a call's life: the one hook its policy carries. */
const hooksOf = (p: MeetingPolicy): ToolLifecycleHooks => { const [hooks] = p.hooks ?? []; assert.ok(hooks, "the meeting's policy carries its hooks"); return hooks; };

test("a meeting's row has no clock and no turn cap, and recovers a sub-agent however little it has done", () => {
  assert.equal("time" in BUDGETS.meeting, false);
  assert.equal("maxTurns" in BUDGETS.meeting, false);
  assert.deepEqual(BUDGETS.meeting.recovery, { minToolCalls: 0, minTokens: 0 });
});

test("when the context runs critically short a sub-agent gives way and the agent that talks does not", () => {
  const p = policy();
  assert.equal(p.shouldExit(SUB, pressure({ critical: true })), true);
  assert.equal(p.shouldExit(VOICE, pressure({ critical: true })), false);
  // With room to spare nobody gives way: there is no clock to run out.
  assert.equal(policy().shouldExit(subAgent(3, { startedAt: -10 * 60_000 }), pressure()), false);
});

test("a sub-agent that is dropped is asked for what it found, even with nothing behind it; a turn of the agent that talks is not", () => {
  const p = policy();
  assert.equal(p.onRecovery(SUB, pressure()).type, "extract");
  assert.equal(p.onRecovery(VOICE, pressure()).type, "skip");
});

test("each agent may call only what is its own, and the agent that talks hands work over whatever the budget says", () => {
  const p = policy();
  assert.match(JSON.stringify(p.onProduced(VOICE, said(null, "web_search"), pressure(), config)), /nudge.*cannot call web_search.*call create_task/);
  for (const verb of Object.values(VERBS)) {
    assert.match(JSON.stringify(p.onProduced(SUB, said(null, verb), pressure(), config)), /nudge.*delegated to you.*then report/);
    assert.equal(p.onProduced(VOICE, said(null, verb), pressure(), config).type, "tool_call");
  }
  // Below the soft line the default would end a turn that calls before any tool has been used; its own calls still go out.
  assert.equal(p.onProduced(VOICE, said(null, VERBS.create), pressure({ headroom: -1 }), config).type, "tool_call");
  assert.notEqual(p.onProduced(SUB, said(null, "web_search"), pressure(), config).type, "nudge");
});

test("a note in place of an answer is sent back, twice at most, counted on the agent's own history", () => {
  const p = policy();
  const note = (times: number): string => p.onProduced(agentOf(1, { toolHistory: sentBack(times) }), said("[1 is working]"), pressure(), config).type;
  assert.deepEqual([note(0), note(1), note(2)].map((type) => type === "nudge"), [true, true, false]);
  // Words of its own are its answer.
  assert.equal(p.onProduced(VOICE, said("It closed at ninety seven dollars."), pressure(), config).type, "free_text_return");
});

test("words alone are never a sub-agent's answer: sent back once, then its turn ends and the pool asks it for what it found", () => {
  const p = policy();
  assert.equal(p.onProduced(SUB, said("Sure, let me check that."), pressure(), config).type, "nudge");
  assert.deepEqual(p.onProduced(subAgent(2, { toolHistory: sentBack(1) }), said("Sure, let me check that."), pressure(), config), { type: "idle", reason: "free_text_stop" });
  // After the work is done too: it hands in through the terminal tool, which is what frees its branch.
  assert.deepEqual(p.onProduced(subAgent(4, { toolCallCount: 3, tokenCount: 400 }), said("It closed at ninety seven dollars."), pressure(), config), { type: "idle", reason: "free_text_stop" });
  assert.equal(p.onRecovery(subAgent(4, { toolCallCount: 3, tokenCount: 400 }), pressure()).type, "extract");
});

test("a sub-agent whose work is over is asked to hand in, in the meeting's own words and never research's", () => {
  const asked = policy().onRecovery(subAgent(4, { toolCallCount: 3, tokenCount: 400 }), pressure());
  assert.equal(asked.type, "extract");
  const { systemPrompt, content } = (asked as Extract<RecoveryAction, { type: "extract" }>).prompt;
  assert.match(systemPrompt, /^Your work on this task ends here\. Hand in what you found with `report`/);
  assert.doesNotMatch(systemPrompt, /research reporter|terminated|budget constraints/);
  assert.equal(content, "Hand in what you found.");
});

test("a sub-agent that must wind up is told so in the meeting's own words", () => {
  // Below the soft line, with work behind it and one more call asked for.
  const told = policy().onProduced(subAgent(4, { toolCallCount: 3 }), said(null, "web_search"), pressure({ headroom: -1 }), config);
  assert.equal(told.type, "nudge");
  assert.match((told as { message: string }).message, /^The room for this task is nearly used up\. Hand in what you have found now with `report`, in no more than \d+ words\.$/);
});

test("a sub-agent asked to hand in what it has gives way at its next step, with room to spare; another, and the agent that talks, do not", () => {
  const p = policy({ handingIn: new Set([SUB.id, VOICE.id]) });
  assert.equal(p.shouldExit(SUB, pressure()), true);
  assert.equal(p.shouldExit(subAgent(5), pressure()), false);
  assert.equal(p.shouldExit(VOICE, pressure()), false);
  // It is asked for what it found, as any sub-agent that gives way is.
  assert.equal(p.onRecovery(SUB, pressure()).type, "extract");
});

test("a change to a task reaches its sub-agent once: after its next result, or in place of its report; never inside the report it was asked for", () => {
  const notes = new Map<number, string[]>([[SUB.id, ["Also describe each figure."]]]);
  const hooks = hooksOf(policy({ notes }));
  const admitted = (agent: Agent) => hooks.afterAdmit?.({ agent, tool: "read_document", args: {}, outcome: "toolResult", result: {} });
  assert.deepEqual(admitted(SUB), { type: "followUp", message: "Also describe each figure." });
  assert.equal(admitted(SUB), undefined);
  // Waiting when it goes to hand in: the report is sent back with the change, which it reads before handing in.
  notes.set(SUB.id, ["Name the figures by number."]);
  const returning = (agent: Agent) => hooks.onReturn?.({ agent, tool: REPORT, args: {}, raw: "{}", result: "found" });
  assert.equal(returning(subAgent(SUB.id, { extracting: true })), undefined);   // a report it was asked for stands
  assert.deepEqual(returning(SUB), { type: "reject", message: "Name the figures by number." });
  assert.equal(returning(SUB), undefined);
});

test("only the agent that talks waits at the end of a stretch", () => {
  const p = policy();
  assert.deepEqual([p.shouldWait(VOICE, "."), p.shouldWait(SUB, ".")], [true, false]);
});

test("the agent that talks reads where work stands once a turn: a second read is told to say what it read, a third ends its turn", () => {
  const p = policy();
  const booked = (outcome: "toolResult" | "nudge") => ({ name: VERBS.read, args: "{}", resultCells: 10, contextAfterPercent: 80, timestamp: 0, outcome });
  const reads = (history: Agent["toolHistory"]) => p.onProduced(agentOf(1, { toolHistory: history }), said("Let me see.", VERBS.read), pressure(), config);
  assert.equal(reads([]).type, "tool_call");
  const second = reads([booked("toolResult")]);
  assert.equal(second.type, "nudge");
  assert.match((second as { message: string }).message, /^You have just read where the work stands\./);
  assert.deepEqual(reads([booked("toolResult"), booked("nudge")]), { type: "free_text_return", content: "Let me see." });
});

test("a call of the agent that talks that starts, changes or ends work ends its turn once booked, with what it said; reading where work stands does not", () => {
  const hooks = hooksOf(policy());
  const admitted = (agent: Agent, tool: string) => hooks.afterAdmit?.({ agent, tool, args: {}, outcome: "toolResult", result: {} });
  for (const verb of [VERBS.create, VERBS.update, VERBS.delete]) assert.deepEqual(admitted(VOICE, verb), { type: "end", result: "On it." });
  assert.equal(admitted(VOICE, VERBS.read), undefined);
  // A sub-agent's results never end its turn this way: it ends on its report.
  assert.equal(admitted(SUB, "web_search"), undefined);
});
