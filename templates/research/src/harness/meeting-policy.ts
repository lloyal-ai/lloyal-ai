/**
 * the policy of a meeting's pool.
 *
 * A meeting is not research. Its pool holds two kinds of agent for as long as the call lasts: the one that talks,
 * whose turns are short and must always be answered, and the sub-agents a task was delegated to, which run for as
 * long as the task takes. A sub-agent is an agent with a caller: it was spawned from inside the talking agent's
 * call. The pool asks its policy about one agent at a time, so this is where the two differ:
 *
 * - **What each may call.** The agent that talks starts, asks after, changes and ends the work of sub-agents; a
 *   sub-agent does the work and hands it in. A call out of place is answered with a sentence in its result's place,
 *   and the turn goes on.
 * - **Where a turn of the agent that talks ends.** It says what it is doing, then starts, changes or ends work: its
 *   turn is over once that call's result is booked, so nothing is said after the call. It asks where work stands once
 *   a turn, and then says it: a second read is told to say what it read, and a third ends the turn.
 * - **A change to a sub-agent's work.** It reaches the sub-agent at its next step: after its next result, or in place
 *   of its report, which it then writes with the change in hand. Never inside a report it was asked for.
 * - **What a turn that ends on words is.** For the agent that talks it is the answer. For a sub-agent it is never
 *   one: a sub-agent ends on the pool's terminal tool, so words alone send it back once, and after that it is
 *   asked for what it found through that tool, which frees its branch.
 * - **Who gives way.** A sub-agent does when the context runs short, or when the agent that talks asks it to hand in
 *   what it has, and is asked for what it found: its work is never lost with it. The agent that talks does not: a
 *   reply is a few dozen tokens, and the person is waiting.
 * - **How a reply is written.** The agent that talks is a speculative agent: it waits at the end of each stretch
 *   the meeting will speak, so that what joins the conversation is what was spoken.
 *
 * Its numbers are the meeting's row in `budgets.ts`, and everything it tells an agent is a file of the meeting's own
 * in `prompts/`: `meeting.nudge-*` and `meeting.recovery`.
 */
import { DefaultAgentPolicy, budgetPolicyOpts } from "@lloyal-labs/lloyal-agents";
import type { Agent, ContextPressure, DefaultAgentPolicyOpts, ProduceAction, RecoveryAction, ToolLifecycleHooks } from "@lloyal-labs/lloyal-agents";
import { BUDGETS } from "./budgets.js";
import { prompt, render } from "./prompts.js";

type Produced = Parameters<DefaultAgentPolicy["onProduced"]>;

/** What a meeting tells its policy of itself. */
export interface MeetingRoles {
  /** The tools the agent that talks may call, by name, the one of them that starts work, and the one that reads where
   *  work stands. */
  readonly control: { readonly names: readonly string[]; readonly create: string; readonly read: string };
  /** What the agent that talks has said so far in this turn: its answer when the turn ends on a call. */
  said(agent: Agent): string;
  /** Whether the agent that talks asked this sub-agent to hand in what it has. */
  handsIn(agent: Agent): boolean;
  /** The next change to this sub-agent's task waiting to reach it, taken as it is read; null when none waits. */
  noteFor(agent: Agent): string | null;
  /** Whether the token the agent that talks has just sampled begins a new stretch of its reply, so that the
   *  stretch before it is whole and waits to be spoken. */
  endsStretch(agent: Agent, text: string): boolean;
}

/** A reply that is nothing but a note in square brackets: the form of the notes the app writes for the agent. */
const ONLY_A_NOTE = /^\s*\[[^\]]*\]\s*$/;
/** How often one agent is sent back to its turn for an answer that is not one. */
const SENT_BACK_AT_MOST = 2;

/** The agent that talks is spawned by the meeting itself; a sub-agent by a call of that agent's. */
const talks = (agent: Agent): boolean => agent.parent === null;
/** How often this agent has been sent back with a sentence for a turn that made no call: the pool books each
 *  one on the agent's own history, as a nudge that names no tool. */
const sentBack = (agent: Agent): number => agent.toolHistory.filter((entry) => entry.outcome === "nudge" && entry.name === "").length;

export class MeetingPolicy extends DefaultAgentPolicy {
  constructor(opts: DefaultAgentPolicyOpts, private readonly meeting: MeetingRoles) {
    super(opts);
  }

  override onProduced(...[agent, parsed, pressure, config]: Produced): ProduceAction {
    const { control } = this.meeting;
    const call = parsed.toolCalls[0];
    const isControl = call !== undefined && control.names.includes(call.name);
    if (talks(agent)) {
      // Its own calls always go out: it never gives way, so no budget stands between it and handing work over. Where
      // work stands it reads once a turn: a second read is told to say what it read, and a third ends the turn.
      if (call && isControl) {
        const reads = call.name === control.read ? agent.toolHistory.filter((entry) => entry.name === control.read).length : 0;
        if (reads === 1) return { type: "nudge", message: render("meeting.nudge-read-once") };
        if (reads > 1) return { type: "free_text_return", content: parsed.content ?? "" };
        return { type: "tool_call", tc: call };
      }
      if (call) return { type: "nudge", message: render("meeting.nudge-not-yours", { tool: call.name, create: control.create }) };
      // It is handed notes in square brackets and now and then answers with one of its own.
      if (ONLY_A_NOTE.test(parsed.content ?? "") && sentBack(agent) < SENT_BACK_AT_MOST) {
        return { type: "nudge", message: render("meeting.nudge-note", { create: control.create }) };
      }
      return super.onProduced(agent, parsed, pressure, config);
    }
    const terminal = config.terminalToolName ?? "";
    if (isControl) return { type: "nudge", message: render("meeting.nudge-your-task", { terminal }) };
    if (!call) {
      // Words alone are never a sub-agent's answer. Before it has looked anything up it is sent back once; after
      // that the turn ends, and the pool asks it for what it found through the terminal tool.
      if (agent.toolCallCount === 0 && sentBack(agent) === 0) {
        return { type: "nudge", message: render("meeting.nudge-look-first", { terminal }) };
      }
      return { type: "idle", reason: "free_text_stop" };
    }
    return super.onProduced(agent, parsed, pressure, config);
  }

  /** The agent that talks never gives way; a sub-agent does when it is asked to hand in what it has, or as the
   *  default says. */
  override shouldExit(agent: Agent, pressure: ContextPressure): boolean {
    return talks(agent) ? false : this.meeting.handsIn(agent) || super.shouldExit(agent, pressure);
  }

  /** A sub-agent that is dropped is asked for what it found. A turn of the agent that talks has nothing to hand in. */
  override onRecovery(agent: Agent, pressure: ContextPressure, budgetTokens?: number): RecoveryAction {
    return talks(agent) ? { type: "skip" } : super.onRecovery(agent, pressure, budgetTokens);
  }

  /** Only the agent that talks is spawned speculative, and it waits where the meeting says a stretch ends. */
  shouldWait(agent: Agent, text: string): boolean {
    return talks(agent) && this.meeting.endsStretch(agent, text);
  }
}

/** The meeting's part of a call's life. A call of the agent that talks that starts, changes or ends work ends its
 *  turn once booked, with what it said before the call: nothing is said after it. A change to a sub-agent's task
 *  reaches it at its next step: after its next result, or in place of its report; a report it was asked for, on its
 *  way out, is left to stand. */
const meetingHooks = (meeting: MeetingRoles): ToolLifecycleHooks => ({
  afterAdmit: ({ agent, tool }) => {
    if (talks(agent)) {
      const acts = meeting.control.names.includes(tool) && tool !== meeting.control.read;
      return acts ? { type: "end", result: meeting.said(agent) } : undefined;
    }
    const change = meeting.noteFor(agent);
    return change ? { type: "followUp", message: change } : undefined;
  },
  onReturn: ({ agent }) => {
    if (agent.extracting) return undefined;
    const change = meeting.noteFor(agent);
    return change ? { type: "reject", message: change } : undefined;
  },
});

/**
 * The policy of a meeting's pool, built in one place: the meeting's row of numbers, what its agents are told, and
 * the rules above. `terminal` is the tool a sub-agent hands in with; the pool binds its own when it opens.
 */
export const meetingPolicy = (meeting: MeetingRoles, terminal: string): MeetingPolicy => new MeetingPolicy(
  budgetPolicyOpts(
    {
      ...BUDGETS.meeting,
      nudge: (input) => render("meeting.nudge-wind-up", input),
      recovery: { prompt: ({ budget }) => prompt("meeting.recovery", { tool: terminal, budget }), ...BUDGETS.meeting.recovery },
    },
    { acceptFreeText: true, terminalToolName: terminal, hooks: [meetingHooks(meeting)] },
  ),
  meeting,
);
