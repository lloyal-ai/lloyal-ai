/**
 * a spoken turn through a pool, on a live stream.
 *
 * The app is handed each live stream that opens (`join`). One that the reader is heard on becomes a meeting: one
 * operation under the app's execution owner, holding one pool for as long as the stream is open. Its orchestrator
 * reads the stream's record. Each thing the reader is heard to have said is one agent, spawned on the meeting's
 * spine with that turn and nothing else.
 *
 * That agent is speculative: it writes on a fork of its own branch, and this app's policy tells the pool when a
 * sampled token begins a new clause, where the pool steps it no further. When the clause's turn to be spoken
 * comes, the orchestrator keeps it (the agent's branch is fast-forwarded to the fork) and speaks it, and the agent
 * goes on to the next clause on a new fork. So the agent is never more than a clause ahead of the reader, and its
 * branch only ever holds whole clauses. When the turn is over, or the reader talks over it, the spine is
 * fast-forwarded to the agent's branch: the clause written ahead is discarded with its fork.
 *
 * A call rings before it is answered. The pool cannot seat anyone until its spine's header has been decoded, which
 * takes seconds, so the meeting tells the view its agent is joining from the moment it opens. The agent picks up by
 * greeting the person: its first turn is the app's own (`prompts/meeting.greeting.eta`), and it has picked up when
 * the first words of that greeting begin to sound. The view rings until then and lets nobody be heard.
 *
 * The agent works through sub-agents with four tools, one noun and four verbs:
 * `create_task` spawns a sub-agent for each task in the SAME pool, from inside the call, and returns once each is
 * seated or says there is no room; `read_tasks` says how each is getting on; `update_task` changes a task under way,
 * which its sub-agent reads at its next step; `delete_task` ends one, dropping its work or, kept, asking it to hand
 * in what it has. A sub-agent holds every enabled source's tools; while it waits on a search or a page the agent
 * that talks is stepped as usual, so the reader can go on talking. It ends on the pool's terminal tool, and what it
 * found is said in a turn of its own. Each step goes to the session trace.
 *
 * What the reader types in the call's chat is heard on their track as if they had said it, and is a turn the same
 * way. What they hand over with it is made available to the pool's tools as it arrives, the agent that talks is told
 * what it was, so a task it hands on can name it, and every sub-agent started after is told it as the source that
 * reads it lists it: every source that reads such things is in the call from its start for that.
 */
import { call, createChannel, createQueue, createSignal, each, ensure, race, scoped, sleep, spawn, until, withResolvers } from "effection";
import type { Channel, Operation, Subscription } from "effection";
import type { Branch, Session } from "@lloyal-labs/sdk";
import { Attachments, Ctx, Events, EvictionRefused, FastForwardRefused, NullTraceWriter, SpawnRefused, Store, Trace, TraceParent, agentPool, withSpine, writeTrace } from "@lloyal-labs/lloyal-agents";
import type { TraceBody } from "@lloyal-labs/lloyal-agents";
import type { Agent, Orchestrator, PoolContext, Tool } from "@lloyal-labs/lloyal-agents";
import { liveVisualAttention } from "@lloyal-labs/live";
import type { LiveAdmission, LiveFact, LiveJoinContext, LivePerceptionView, LiveStream, PerceptionAdmission, VisualAttention } from "@lloyal-labs/live";
import { ability, abilityToc, citedReport, participating, renderAgentPreamble, renderSpine, service, useWire } from "@lloyal-labs/rig";
import { CreateTasks, ReadTasks, Tasks } from "@lloyal-labs/conversation-ability";
import type { Ability, Handlers, OcrReading } from "@lloyal-labs/rig";
import type { Attachment } from "@lloyal-labs/media";
import type { Execution } from "@lloyal-labs/rig";
import type { Command, MeetingTaskState, MeetingTurnEnd, WorkflowEvent } from "../protocol.js";
import { meetingPolicy } from "./meeting-policy.js";
import { render } from "./prompts.js";
import type { OcrCache } from "./ocr-cache.js";
import "./trace-types.js";

const MEETING = "meeting";
/** The most OCR text one frame note carries; the detail image remains available to `look` for the rest. */
const OCR_NOTE_MAX_CHARS = 600;
const OCR_CHROME = /\bFile Edit View History Bookmarks Profiles Tab Window Help\b/;

/** The lines worth noting from one reading, changed against the last reading of that source, capped. */
function ocrNoteText(reading: OcrReading, previous: readonly string[] | undefined): { text: string; lines: string[] } {
  const lines = [...new Set(reading.lines.map((line) => line.text.trim()).filter((line) => line.length > 0 && !OCR_CHROME.test(line)))];
  const fresh = previous === undefined ? lines : lines.filter((line) => !previous.includes(line));
  let text = "";
  for (const line of fresh) {
    const next = text ? `${text}\n${line}` : line;
    if (next.length > OCR_NOTE_MAX_CHARS) {
      if (!text) text = line.slice(0, OCR_NOTE_MAX_CHARS - 1).trimEnd() + "…";
      break;
    }
    text = next;
  }
  return { text, lines };
}
const words = (text: string): number => text.trim().split(/\s+/).filter(Boolean).length;
/** How many words a clause must have run before a comma ends it. A reply's first words are cut early, so its first
 *  sound comes early. After that a clause is cut only once it is long: this voice starts sounding a clause of a
 *  second or so in about 0.2 s, one of four seconds in about 0.6 s and one of ten in over a second (measured), and
 *  a clause is spoken whole once it has begun. */
const COMMA_ENDS_A_CLAUSE_OF = { first: 4, later: 12 } as const;
/** The clause that ends just before what is being written now, and what is left: a sentence, or what runs to a
 *  comma once it is long enough to be spoken as one. Asked of a reply as it is written, so the comma looked for is
 *  the last one, the one just written past. */
export function clauseOf(text: string, first: boolean): [string, string] | null {
  const sentence = text.match(/^([\s\S]*?[.!?…]["')\]]?)\s+([\s\S]*)$/);
  if (sentence && words(sentence[1]!) >= 1) return [sentence[1]!, sentence[2]!];
  const clause = text.match(/^([\s\S]*[,;:—–])\s+(\S*)$/);
  return clause && words(clause[1]!) >= COMMA_ENDS_A_CLAUSE_OF[first ? "first" : "later"] ? [clause[1]!, clause[2]!] : null;
}
/** The clause to speak, once what is being written shows one has ended and the reply so far holds all of it; null
 *  until then. `after` is the reply with the token just written at its end. A token that carries the clause's own
 *  stop (`.\n\n`) ends nothing: the clause is spoken at the token after, once its stop is written. What the reply
 *  holds past the clause (the start of the next word, from a token like `. H`) is the next clause's. */
export function heldClause(pending: string, after: string, first: boolean): string | null {
  const cut = clauseOf(after, first);
  return cut !== null && pending.startsWith(cut[0]) ? cut[0] : null;
}
const speakable = (text: string): string => text.replace(/[*#`_>|<]/g, " ").replace(/\s+/g, " ").trim();

/** A clause of a reply: when it was asked for, when all of it had been sent, and how long it sounds. */
interface Clause { text: string; calledAt?: number; sentAt?: number; secs?: number }
/** How long this voice takes to start sounding a clause once it is asked for (0.2 to 0.6 s measured for the clauses
 *  cut here), so the next clause is asked for that long before the one before it is due to end. */
const VOICE_FIRST_SOUND_MS = 500;
/** The track the agent speaks on: the harness's own voice. */
const VOICE = "agent";

/** When a call began, as the agent that talks is told it: the day and the time by this machine's clock, and the
 *  place that clock keeps time for. */
const begun = (at: Date): { date: string; time: string; place: string } => ({
  date: at.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" }),
  time: at.toLocaleTimeString("en-GB", { hour: "numeric", minute: "2-digit", hour12: true }),
  place: Intl.DateTimeFormat().resolvedOptions().timeZone.split("/").pop()!.replaceAll("_", " "),
});

/** One agent's reply as it is written: how much of the stretch it is writing has been cut into clauses, its
 *  clauses in order, and whether it has finished writing. */
interface Reply { cutAt: number; clauses: Clause[]; written: boolean; wake: ReturnType<typeof createQueue<void, never>>; n?: number; agentId?: number }

/** One thing a sub-agent did, in a few words: the search it ran or the page it read, and what came back. */
function stepOf(tool: string, args: string): string {
  let named: Record<string, unknown> = {};
  try { named = JSON.parse(args) as Record<string, unknown>; } catch { /* a call's arguments that are not an object name nothing */ }
  const what = [named.query, named.url, named.pattern, named.filename].find((value): value is string => typeof value === "string");
  return what ? `${tool}: ${what.slice(0, 120)}` : tool;
}
function cameBack(result: string): string {
  try {
    const parsed: unknown = JSON.parse(result);
    if (Array.isArray(parsed)) return `${parsed.length} results${typeof (parsed[0] as { title?: unknown })?.title === "string" ? `, first "${String((parsed[0] as { title: string }).title).slice(0, 80)}"` : ""}`;
    const page = parsed as { title?: unknown; error?: unknown };
    if (typeof page?.error === "string") return `failed: ${page.error.slice(0, 80)}`;
    if (typeof page?.title === "string") return `"${page.title.slice(0, 80)}"`;
  } catch { /* a result that is not JSON is only known to have come back */ }
  return "done";
}

/** The track a view sends the reader's voice on. */
const READER = "user";

/** Whether a track joins a stream, read from its record: yes once it does, no when the stream ends first. */
function* joins(facts: Subscription<LiveFact, void>, track: string): Operation<boolean> {
  for (let next = yield* facts.next(); !next.done; next = yield* facts.next()) {
    if (next.value.type === "track" && next.value.track === track) return true;
  }
  return false;
}

/** Whether a source reads a root: what it says it can read changes when it is given that root. A source that
 *  advertises nothing, or whose contents are its own, reads none. */
const reads = (source: Ability, root: Attachment): boolean => {
  const given = abilityToc(source, [root]);
  return given !== null && given !== abilityToc(source, []);
};

/** What the agent that talks is told of what the reader handed over: each thing a source can read, as that source
 *  describes it, and how many nothing here can open. */
function sharedNote(sources: readonly Ability[], handed: readonly Attachment[]): string {
  const described = sources.flatMap((source) => {
    const readable = handed.filter((root) => reads(source, root));
    const toc = readable.length > 0 ? abilityToc(source, readable) : null;
    return toc ? [toc] : [];
  });
  const opened = handed.filter((root) => sources.some((source) => reads(source, root))).length;
  return render("meeting.shared", { described: described.join("\n"), unopened: handed.length - opened });
}

/** What a sub-agent is spawned with: told what the sources are, the files the call has been handed as each source
 *  that reads them lists them, that `tool`, the report, is its way back, and the skill of `source`, the one its task
 *  is for, as a research task is told its ability's. The files are listed here because this list is how it knows a
 *  file by the name its tools take. */
export const taskPrompt = (sources: readonly Ability[], shared: readonly Attachment[], tool: string, source?: Ability): string => {
  const preamble = [render("meeting.task", { tool }), ...(source ? [renderAgentPreamble(source)] : [])].join("\n\n");
  return [renderSpine({ abilities: [...sources], reference: shared }), render("inquiry.system", { preamble, tool, takesSources: false, writesTheAnswer: true })].join("\n\n");
};

/** What a sub-agent is asked: the task as the agent that talks put it, and what the reader said in the turn that
 *  started it, in their own words, so how they asked reaches whoever does the work. */
export const taskContent = (task: string, words: string): string => render("meeting.asked", { task, words });

/** Whether the next turn owes the cut ending, after a turn: one kept with a cut reply leaves it owed, one kept whole
 *  has closed what was owed, and one not kept leaves it as it was. */
export const owesEnding = (owed: boolean, turn: { kept: boolean; cut: boolean }): boolean => (turn.kept ? turn.cut : owed);

/** Which agent is seated on each task now. A task's spawn carries the key the meeting gives it, and a heal seats its
 *  replacement under the same key, so a task is reached through whichever agent sits on it, never the first one. */
export function taskSeats(): {
  /** The key a task's agents are spawned under. */
  open(task: number): string;
  /** An agent was seated under a key: a task's first, or a heal's replacement. Any other key seats it on no task. */
  seat(key: string | undefined, agentId: number): void;
  taskOf(agentId: number): number | undefined;
  agentOn(task: number): number | undefined;
} {
  const tasks = new Map<string, number>();
  const seated = new Map<number, number>();
  return {
    open(task) {
      const key = `task-${task}`;
      tasks.set(key, task);
      return key;
    },
    seat(key, agentId) {
      const task = key === undefined ? undefined : tasks.get(key);
      if (task !== undefined) seated.set(task, agentId);
    },
    taskOf: (agentId) => [...seated].find(([, id]) => id === agentId)?.[0],
    agentOn: (task) => seated.get(task),
  };
}

/** What the app does on a live stream: a stream that carries the reader's voice is a meeting, from the moment
 *  it does and for as long as it is open. And what the person asks of the call on now, which only that call hears:
 *  between calls nothing listens. */
export function meetings({ run, session, ocr }: { run: Execution; session: Session; ocr?: OcrCache }): {
  join(stream: LiveStream, context: LiveJoinContext): Operation<void>;
  handlers: Handlers<Command>;
} {
  const thinkingToggled = createChannel<void, void>();
  return {
    handlers: { *toggle_thinking() { yield* thinkingToggled.send(); } },
    join: function* join(stream, context) {
      const { perception, admission } = context;
      if (!perception || !admission) return stream.close("This harness did not offer live perception.");
      const facts = stream.facts;
      // A stream opened only to read an answer aloud never carries the reader's track, and is never a meeting.
      if (!(yield* joins(facts, READER))) return;
      if (run.busy) return stream.close("A call can start once the run settles.");
      const writer = (yield* Trace.get()) ?? new NullTraceWriter();
      const parent = (yield* TraceParent.get()) ?? null;
      const log = (event: { type: `meeting:${string}` } & Record<string, unknown>): void =>
        writeTrace(writer, parent, { ...event, stream: stream.address } as TraceBody);
      const over = yield* run.replace(MEETING, () => meeting(stream, session, run, log, thinkingToggled, perception, facts, admission, ocr));
      // The stream going ends the meeting; the meeting going, to other work or a failure, ends the stream.
      yield* ensure(function* () {
        log({ type: "meeting:left", running: run.current });
        if (run.current === MEETING) yield* run.stop();
      });
      try { yield* over; } catch (error) { log({ type: "meeting:failed", error: error instanceof Error ? error.message : String(error) }); }
      finally { ocr?.clear(); }
      stream.close("The call ended.");
    },
  };
}

function* meeting(
  stream: LiveStream, session: Session, run: Execution, trace: (event: { type: `meeting:${string}` } & Record<string, unknown>) => void,
  thinkingToggled: Channel<void, void>, perception: LivePerceptionView, facts: Subscription<LiveFact, void>, admission: LiveAdmission,
  ocrCache?: OcrCache,
): Operation<void> {
  const ctx = yield* Ctx.expect();
  const store = yield* Store.expect();
  const attachmentsStore = yield* Attachments.expect();
  const ocrLines = new Map<string, readonly string[]>();
  let visual: VisualAttention | null = null;
  // What the view is told of the meeting, beside what every agent of its pool says of itself on the same wire:
  // that it is on, each task and where it stands, what the agent that talks is doing, and what was said.
  const wire = yield* useWire<WorkflowEvent>();
  const tell = (event: WorkflowEvent): Operation<void> => { trace({ type: "meeting:told", event }); return wire.send(event); };
  function* taskIs(task: number, words: string, state: MeetingTaskState): Operation<void> {
    const known = record.get(task);
    if (known) record.set(task, { ...known, state, ended: state === "delegated" ? null : Date.now() });
    yield* tell({ type: "meeting:task", task, words, state });
  }
  // A call is handed files while it runs, so it takes every source that reads them, with none handed over yet.
  const sources = yield* participating([], [], { stagedLater: true });
  // The agent that talks is the conversation ability's: who it is, how it holds a call, and its four task tools,
  // which work on this call's tasks through the `Tasks` the meeting provides below.
  const conversation = yield* ability("conversation");
  const nameOf = (kind: abstract new (...args: never[]) => Tool): string => conversation.tools.find((tool) => tool instanceof kind)?.name ?? "";
  const [CREATE, READ] = [CreateTasks, ReadTasks].map(nameOf);
  const report = citedReport.tool;
  /** The tasks delegated and not yet done, each by the number the agent that talks is told it by: the task as it was
   *  started, each change made to it since, the changes yet to reach its sub-agent, and whether it was asked to hand
   *  in what it has, and how many times the reader had spoken when it was started. */
  const delegated = new Map<number, { task: string; agent: Agent; began: number; askedAt: number; cancelled: boolean; changes: string[]; unread: string[]; handingIn: boolean }>();
  /** A task in words, as it now stands: as it was started, then each change made to it. */
  const wordsOf = (task: { task: string; changes: readonly string[] }): string => [task.task, ...task.changes].join("; then: ");
  /** Which agent sits on each task now: a heal seats its replacement under the task's key. */
  const seats = taskSeats();
  /** The task a sub-agent is at work on, if it is at work on one. */
  const taskOf = (agent: Agent) => {
    const n = seats.taskOf(agent.id);
    return n === undefined ? undefined : delegated.get(n);
  };
  /** Every task delegated in this meeting, done or not: where it stands, since when, and what came of it. */
  const record = new Map<number, { task: string; state: MeetingTaskState; began: number; ended: number | null; found: string }>();
  /** What was done on each task, in order, by whichever agent sat on it: each call made, and what came back. */
  const did = new Map<number, string[]>();
  /** How sub-agents are getting on, as the agent that talks is told it: all of them, or the ones it names. */
  const progress = (asked: readonly number[]): unknown => {
    const about = [...record].filter(([n]) => asked.length === 0 || asked.includes(n));
    if (about.length === 0) return { subAgents: [], note: "No sub-agent has been given anything yet." };
    return {
      subAgents: about.map(([n, task]) => ({
        number: n,
        task: task.task,
        state: task.state === "delegated" ? "working" : task.state,
        seconds: Math.round(((task.ended ?? Date.now()) - task.began) / 1000),
        did: (did.get(n) ?? []).slice(-6),
        ...(task.found ? { found: task.found.slice(0, 500) } : {}),
      })),
    };
  };
  /** What the reader has handed over in the call so far, each root once, by its digest: what a sub-agent is told of. */
  const shared = new Map<string, Attachment>();
  /** What has come of finished tasks and is yet to be said, and whether the reader has spoken since it was asked. */
  const found: { task: string; findings: string; movedOn: boolean }[] = [];
  /** How many turns the reader has taken: what says whether the talk has moved on since a task was started. */
  let readerTurns = 0;
  let numbered = 0;
  /** The pool the meeting runs in, from the moment its orchestrator starts: what `create_task` spawns into. */
  let inPool: PoolContext | null = null;
  /** The spine, what every agent of the call shares: the tools. A sub-agent forks from it, so it never holds who the
   *  agent that talks is, nor the conversation, which grow on a fork of it. */
  let commonSpine: Branch | null = null;
  /** What the reader said in the turn each agent that talks is answering, by the agent: a task it starts carries it. */
  const askedIn = new Map<number, string>();
  /**
   * Work starts: a sub-agent is spawned for the task in the pool this call runs in, and the call that asked goes on
   * once it is seated. A spawn asked for from inside a tool call is carried for as long as the call waits, never
   * refused, so room is asked for first: a vacant sequence, and the context to hold the task.
   */
  function* create(task: string, source: string | undefined, caller: Agent | undefined): Operation<string | null> {
    const pool = inPool, parent = commonSpine;
    if (!pool || !parent) return "The call is not ready to hand work over yet.";
    // A task names its source as a routing hint, as a research task does; one that names none takes the first.
    const ability = sources.find((s) => s.manifest.protocol.name === source) ?? sources[0];
    const systemPrompt = taskPrompt(sources, [...shared.values()], report.name, ability);
    const content = taskContent(task, caller ? askedIn.get(caller.id) ?? "" : "");
    if (store.available < 1 || !pool.canFit(ctx.tokenizeSync(`${systemPrompt}\n${content}`, false).length)) {
      trace({ type: "meeting:task", step: "noRoom", words: task, sequences: store.available });
      return "There is no room for another sub-agent until one finishes or is stopped.";
    }
    const n = ++numbered;
    const key = seats.open(n);
    try {
      const agent = yield* pool.spawn({ content, systemPrompt, parent, key, ...(ability ? { assignedAbility: ability.manifest.name } : {}) });
      seats.seat(key, agent.id);
      delegated.set(n, { task, agent, began: Date.now(), askedAt: readerTurns, cancelled: false, changes: [], unread: [], handingIn: false });
      record.set(n, { task, state: "delegated", began: Date.now(), ended: null, found: "" });
      trace({ type: "meeting:task", task: n, step: "delegated", agentId: agent.id, words: task, source: ability?.manifest.protocol.name ?? null, sequences: store.available });
      yield* taskIs(n, task, "delegated");
      somethingHeard.add();
      return null;
    } catch (error) {
      trace({ type: "meeting:task", step: "notDelegated", words: task, error: error instanceof Error ? error.message : String(error) });
      return error instanceof SpawnRefused ? "There is no room for another sub-agent until one finishes or is stopped." : "It could not be started.";
    }
  }
  /** Work under way changes: the change waits to reach its sub-agent at its next step, and the task reads as changed
   *  wherever it is shown. */
  function* update(n: number, change: string): Operation<string | null> {
    const task = delegated.get(n);
    if (!task || task.cancelled || task.handingIn) return "No sub-agent is at work under that number.";
    task.changes.push(change);
    task.unread.push(render("meeting.update", { change }));
    const words = wordsOf(task);
    record.set(n, { ...record.get(n)!, task: words });
    trace({ type: "meeting:task", task: n, step: "updated", change });
    yield* taskIs(n, words, "delegated");
    return null;
  }
  /** Work ends. Kept, its sub-agent is asked to hand in what it has at its next step, and what it found is said as any
   *  finding is. Not kept, its agent is discarded, as the reader's own stop of an agent would discard it. */
  function* end(n: number, keep: boolean): Operation<boolean> {
    const task = delegated.get(n);
    if (!task || task.cancelled || task.handingIn) return false;
    if (keep) {
      task.handingIn = true;
      trace({ type: "meeting:task", task: n, step: "handingIn", words: wordsOf(task) });
      return true;
    }
    task.cancelled = true;
    const seated = seats.agentOn(n);
    if (seated !== undefined) run.cancel(seated);
    trace({ type: "meeting:task", task: n, step: "cancelled", words: wordsOf(task) });
    yield* taskIs(n, wordsOf(task), "cancelled");
    return true;
  }
  // A pool has one set of tools, on its shared header: the four the talking agent calls, the sources' tools an
  // agent a task was delegated to calls, and the report. Which agent may call which is this app's policy, below.
  const tools: Tool[] = [...conversation.tools, ...sources.flatMap((source) => [...source.tools]), report];
  // The call's tasks, as the conversation's tools reach them, for as long as the meeting runs.
  yield* Tasks.set({ start: create, progress, change: update, end });

  const replies = new Map<number, Reply>();
  const replyOf = (agentId: number): Reply =>
    replies.get(agentId) ?? replies.set(agentId, { cutAt: 0, clauses: [], written: false, wake: createQueue<void, never>() }).get(agentId)!;
  const written = (agent: Agent, more = ""): { content: string; calls: number } => {
    const parsed = ctx.parseChatOutput(agent.rawOutput + more, agent.fmt.format, { generationPrompt: agent.fmt.generationPrompt, parser: agent.fmt.parser, isPartial: true });
    return { content: parsed.content ?? "", calls: parsed.toolCalls.length };
  };
  const say = (reply: Reply, text: string): boolean => {
    const clause = speakable(text);
    if (!clause) return false;
    reply.clauses.push({ text: clause });
    if (reply.n !== undefined && reply.agentId !== undefined) trace({ type: "meeting:clause", n: reply.n, agentId: reply.agentId, index: reply.clauses.length - 1, step: "written", text: clause });
    reply.wake.add();
    return true;
  };

  /**
   * Whether a token the agent that talks has just sampled begins a new clause, which is where the pool steps it
   * no further until the clause before has been kept. A clause ends at a sentence's end, at a comma for a reply's
   * first words so its first sound comes early, or where the agent begins a call. What may be spoken is the
   * template parser's content, which keeps a call and any reasoning out of it.
   */
  const endsStretch = (agent: Agent, text: string): boolean => {
    try {
      const reply = replyOf(agent.id);
      const before = written(agent), after = written(agent, text);
      if (before.content.length < reply.cutAt) reply.cutAt = 0;   // a new stretch of words, after a call's result
      const pending = before.content.slice(reply.cutAt);
      // A call begins where the parser first reports one, or on the first token of what the template says opens one.
      const opener = text.trim();
      const beginsCall = after.calls > before.calls
        || (opener !== "" && agent.fmt.grammarTriggers.some((trigger) => typeof trigger.value === "string" && trigger.value.trim().startsWith(opener)));
      // A call takes everything written before it; a clause, only itself.
      const clause = beginsCall ? pending : heldClause(pending, after.content.slice(reply.cutAt), reply.clauses.length === 0);
      if (clause === null || !say(reply, clause)) return false;
      reply.cutAt += clause.length;
      return true;
    } catch (error) {
      trace({ type: "meeting:policyFailed", agentId: agent.id, error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  };
  // The pool's policy is the meeting's own, on the meeting's own numbers: see `meeting-policy.ts`.
  const policy = meetingPolicy({
    control: { names: conversation.manifest.protocol.tools, create: CREATE, read: READ },
    said: (agent) => replyOf(agent.id).clauses.map((clause) => clause.text).join(" "),
    endsStretch,
    handsIn: (agent) => taskOf(agent)?.handingIn ?? false,
    noteFor: (agent) => taskOf(agent)?.unread.shift() ?? null,
  }, report.name);

  /** When each agent wrote its first token, and each call it made: when it went out and when its result came back. */
  const firstTokenAt = new Map<number, number>();
  const calls = new Map<number, { tool: string; out: number; back?: number }[]>();
  const bus = yield* (yield* Events.expect());
  yield* spawn(function* () {
    for (let next = yield* bus.next(); !next.done; next = yield* bus.next()) {
      const event = next.value;
      if (event.type === "agent:spawn") {
        seats.seat(event.key, event.agentId);
      } else if (event.type === "agent:produce") {
        if (!firstTokenAt.has(event.agentId)) firstTokenAt.set(event.agentId, Date.now());
      } else if (event.type === "agent:tool_call") {
        calls.set(event.agentId, [...(calls.get(event.agentId) ?? []), { tool: event.tool, out: Date.now() }]);
        const n = seats.taskOf(event.agentId);
        if (n !== undefined) did.set(n, [...(did.get(n) ?? []), stepOf(event.tool, event.args)]);
      } else if (event.type === "agent:tool_result") {
        const last = calls.get(event.agentId)?.at(-1);
        if (last) last.back = Date.now();
        const n = seats.taskOf(event.agentId);
        const steps = n === undefined ? undefined : did.get(n);
        if (steps?.length) steps[steps.length - 1] = `${steps[steps.length - 1]} (${cameBack(event.result)})`;
      }
    }
  });
  // The voice's first clause of a session takes far longer to start sounding than any after it (0.9 s against
  // 0.2 s, measured). So one is made here and heard by nobody, while the person is still saying hello. A voice
  // that cannot be warmed is only a slower first reply.
  yield* spawn(function* () {
    const began = Date.now();
    try {
      const voice = yield* service("speech");
      for (const _ of yield* each(voice.speak("Hello."))) yield* each.next();
      trace({ type: "meeting:voiceWarmed", ms: Date.now() - began });
    } catch (error) {
      trace({ type: "meeting:voiceWarmed", error: error instanceof Error ? error.message : String(error) });
    }
  });
  /** Whether the agent that talks thinks before it answers. A turn that thinks hands work on more surely and is
   *  slower to begin, so each call starts without, and the person turns it on and off; its sub-agents always think.
   *  A turn reads it as it is spawned. It is offered only when the model's template renders reasoning, which the
   *  template says of a conversation it accepts: one with a turn of the person's. */
  let thinks = false;
  const offered = ctx.formatChatSync(JSON.stringify([{ role: "user", content: "Hello." }]), { enableThinking: true }).supportsThinking;
  // However the meeting ends, the log says that it did: a line missing after a session is a teardown that threw.
  yield* tell({ type: "meeting:open" });
  yield* tell({ type: "meeting:thinking", on: thinks, offered });
  const toggles = yield* thinkingToggled;
  yield* spawn(function* () {
    for (let next = yield* toggles.next(); !next.done; next = yield* toggles.next()) {
      if (!offered) continue;
      thinks = !thinks;
      yield* tell({ type: "meeting:thinking", on: thinks, offered });
    }
  });
  yield* ensure(function* () {
    trace({ type: "meeting:ended" });
    yield* wire.send({ type: "meeting:closed" });
  });
  // The agent has not picked up yet, and the view is told so: it rings, and the person is not heard, until the
  // agent's first words begin to sound, or its first turn is over with none.
  const openedAt = Date.now();
  let pickedUp = false;
  const pickUp = (how: "greeting" | "nothing said"): void => {
    if (pickedUp) return;
    pickedUp = true;
    trace({ type: "meeting:pickedUp", how: how === "nothing said" ? "nothingSaid" : "greeting", ms: Date.now() - openedAt });
  };
  yield* tell({ type: "meeting:participant", participant: "agent", doing: "joining" });

  // The stream's record, read for the whole meeting: what the reader is heard to have said is a turn to take, the
  // reader being heard at all while a reply is in hand is a barge-in, and the reader's track ending ends the call.
  // Everything heard since the last turn was taken is ONE turn: a reader who pauses mid-sentence is captioned in
  // pieces, and each piece is not a turn of its own.
  const heardSince: Extract<LiveFact, { type: "heard" }>[] = [];
  const somethingHeard = createQueue<void, void>();
  let pendingChange: PerceptionAdmission | null = null;
  let changeQueued = false;
  const changeWake = createQueue<void, void>();
  const speechSignal = createSignal<void, void>();
  const readerEndSignal = createSignal<void, void>();
  const changeSignal = createSignal<void, void>();
  let readerEnded = false;
  let speakingNow = false;
  yield* spawn(function* () {
    for (let next = yield* admission.requests.next(); !next.done; next = yield* admission.requests.next()) {
      pendingChange = next.value;
      changeSignal.send();
      if (!changeQueued) { changeQueued = true; changeWake.add(); }
    }
  });
  /** How far the view has sounded the agent's voice, as a count of its samples: what a turn's trace says was heard. */
  let played = 0;
  let bargeIn: ((at: number) => void) | null = null;
  let lastBargeHearing = "";
  yield* spawn(function* () {
    for (let next = yield* facts.next(); !next.done; next = yield* facts.next()) {
      const fact = next.value;
      if (fact.type === "heard" && (fact.text.trim() || (fact.attachments?.length ?? 0) > 0)) {
        // How sure the listener was that the turn had ended, and how long after its last word it said so: one it
        // was not sure of is said only after a longer quiet.
        heardSince.push(fact);
        speakingNow = false;
        somethingHeard.add();
        speechSignal.send();
      } else if (fact.type === "hearing" && fact.text.trim()) {
        speakingNow = true;
        speechSignal.send();
        // When the reader's words were first read, and whether they cut a reply: what barge-in is measured by.
        const track = stream.tracks.get(fact.track);
        const at = (sample: number): number | null => (track ? Math.round(Date.now() - (track.startedAt + (sample / track.sampleRate) * 1000)) : null);
        if (bargeIn) { lastBargeHearing = fact.id; bargeIn(Date.now()); }
      }
      else if (fact.type === "played" && fact.track === VOICE) {
        played = fact.sample;
        // The page says the agent's voice has sounded: that is when it has picked up, and the call stops ringing.
        if (!pickedUp && played > 0) {
          pickUp("greeting");
          yield* tell({ type: "meeting:participant", participant: "agent", doing: "speaking" });
        }
      }
      else if (fact.type === "end" && fact.track === READER) {
        readerEnded = true;
        readerEndSignal.send();
        break;
      }
    }
    somethingHeard.close();
  });
  /** What the reader said in a turn that was dropped before any of its reply began to be spoken: it is said
   *  again at the head of the next turn, so the spine never holds a turn nobody answered. */
  let carried = "";
  /** Whether a turn has joined the conversation yet. Until one has, each turn is told who the agent that talks is,
   *  as its system prompt beside what it answers: many models' templates render a system prompt only with a turn
   *  of the person's. The first turn kept holds it, so every turn after forks below it and is told nothing again. */
  let introduced = false;
  /** Whether the last turn kept was talked over and nothing kept since has closed it: the next turn then writes the
   *  cut ending ahead of the separator that closes it, so the conversation does not show a cut reply as a finished one. */
  let owed = false;
  const cut = render("meeting.cut");

  const callTime = (ms: number): string => `${Math.floor(ms / 60000)}m${((ms % 60000) / 1000).toFixed(2)}s`;

  /** One frame note for an utterance or change admission: capture time, selection time, and the age the model is
   *  looking at. OCR text is awaited only for the latest detail. */
  function* frameNote(request: PerceptionAdmission): Operation<{ note: string; alreadyLiveNote: string; notedLines?: readonly string[] }> {
    const snapshot = request.snapshot;
    const details = snapshot.moments.flatMap((m) => m.detailIds);
    const latest = snapshot.observations.at(-1);
    const capturedAtMs = latest ? Math.max(0, latest.endMs - openedAt) : Math.max(0, request.trigger.atMs - openedAt);
    const selectedAtMs = Math.max(0, request.trigger.atMs - openedAt);
    const ageMs = latest ? Math.max(0, request.trigger.atMs - latest.endMs) : 0;
    let text = "";
    let notedLines: readonly string[] | undefined;
    const entry = latest ? ocrCache?.get(latest.detail.digest) : undefined;
    if (latest && entry) {
      ocrCache?.prioritize(latest.detail.digest);
      const wasSettled = entry.settledAt !== undefined;
      const started = Date.now();
      const reading = yield* until(entry.promise);
      const waited = Date.now() - started;
      if (entry.error) {
        trace({ type: "meeting:ocr", digest: latest.detail.digest, cached: wasSettled, ms: waited, totalMs: (entry.settledAt ?? Date.now()) - entry.startedAt, error: entry.error });
      } else if (reading) {
        const noted = ocrNoteText(reading, ocrLines.get(snapshot.source));
        text = noted.text;
        notedLines = noted.lines;
        trace({ type: "meeting:ocr", digest: latest.detail.digest, cached: wasSettled, ms: waited, totalMs: (entry.settledAt ?? Date.now()) - entry.startedAt, chars: text.length });
      }
    }
    const detail = details.at(-1) ?? "";
    const vars = {
      source: snapshot.source,
      capturedAt: callTime(capturedAtMs),
      selectedAt: callTime(selectedAtMs),
      age: `${(ageMs / 1000).toFixed(2)}s`,
      detail,
    };
    return {
      note: render("meeting.frame", { ...vars, reused: false, text }),
      alreadyLiveNote: render("meeting.frame", { ...vars, reused: true, text: "" }),
      ...(notedLines ? { notedLines } : {}),
    };
  }

  /** One turn: the agent that answers, each clause kept and spoken in its turn, and the spine fast-forwarded to
   *  what the agent's branch holds when the turn is over or talked over. `words` is what the reader said in it, in
   *  their own words; none in a turn of the app's own. */
  function* turn(
    pool: PoolContext,
    heard: Extract<LiveFact, { type: "heard" }> | null,
    said: string,
    n: number,
    words = "",
    span?: { startSample: number; endSample: number },
  ): Operation<boolean> {
    const heardAt = Date.now();
    const track = heard ? stream.tracks.get(heard.track) : undefined;
    const startSample = span?.startSample ?? heard?.startSample;
    const endSample = span?.endSample ?? heard?.endSample;
    const spokeUntil = heard && track && endSample !== undefined
      ? track.startedAt + (endSample / track.sampleRate) * 1000 : heardAt;
    const sequencesBefore = store.available;
    const barged = withResolvers<number>();
    let heardBeforeReply = false;
    // Partial speech during OCR/admission is a correction already underway: register barge-in before prefill so
    // its final transcript cannot arrive after the prefill check and leave the reply uninterrupted.
    bargeIn = (at) => { heardBeforeReply = true; barged.resolve(at); };
    // While the call still rings the agent is joining, whatever it is writing: the ring ends on its first words.
    const heardBeforePrefill = heardSince.length;
    if (heard && track && startSample !== undefined && endSample !== undefined) {
      const window = perception.utteranceWindow(heard, span);
      if (window) {
        const request = admission.requestUtterance({
          startMs: window.startMs,
          endMs: window.endMs,
          ...(heard ? { utteranceId: heard.id } : {}),
          ...(words ? { text: words } : {}),
        });
        if (request) {
          const snapshot = request.snapshot;
          const { note, alreadyLiveNote, notedLines } = yield* frameNote(request);
          if (visual) {
            const visualAdmission = yield* visual.admitSnapshot(snapshot, note, { alreadyLiveNote });
            if (visualAdmission.kind === "admitted" && !visualAdmission.alreadyLive && notedLines) ocrLines.set(snapshot.source, notedLines);
            if (visualAdmission.kind === "admitted" && pendingChange
                && pendingChange.track === request.track
                && pendingChange.trigger.kind === "change"
                && pendingChange.trigger.atMs <= request.trigger.atMs) {
              pendingChange = null;
            }
            trace({
              type: "meeting:visual",
              n,
              requestId: request.id,
              outcome: visualAdmission.kind,
              ...(visualAdmission.kind === "admitted"
                ? { alreadyLive: visualAdmission.alreadyLive, moved: visualAdmission.moved, roots: visualAdmission.roots.length, detailIds: visualAdmission.detailIds, media: visualAdmission.media }
                : {}),
              note: visualAdmission.kind === "admitted" && visualAdmission.alreadyLive ? alreadyLiveNote : note,
              observations: snapshot.observations.map((o) => ({
                id: o.id,
                source: o.source,
                track: o.track,
                timeMs: o.timeMs,
                endMs: o.endMs,
                timesMs: o.timesMs,
                rootDigests: o.roots.map((r) => r.digest),
                detailDigest: o.detail.digest,
              })),
            });
          }
        }
      }
    }
    // Speech that arrived while the visual context was being admitted belongs to the next turn, not this one:
    // drop this turn before spawning so its reply cannot speak over the correction already waiting. Partial
    // speech counts even before its final transcript arrives.
    if (heardSince.length > heardBeforePrefill || heardBeforeReply) {
      bargeIn = null;
      return true;
    }
    // A correction received while the pool is seating the turn must still stop the reply before it starts.
    bargeIn = barged.resolve;
    if (pickedUp) yield* tell({ type: "meeting:participant", participant: "agent", doing: "thinking" });
    const reasons = thinks;
    const agent: Agent = yield* pool.spawn({ content: said, systemPrompt: introduced ? "" : identity, key: `turn-${n}`, speculative: true, enableThinking: reasons, ...(owed ? { ending: cut } : {}) });
    askedIn.set(agent.id, words);
    const seatedAt = Date.now();
    const reply = replyOf(agent.id);
    reply.n = n; reply.agentId = agent.id;
    const from = heard ? "reader" : n === 0 ? "greeting" : "work";
    trace({ type: "meeting:turnStarted", n, agentId: agent.id, from, said, heard: heard ? [heard.id] : [] });

    // The agent has stopped for good: what is left of its words is its last clause, whole on its fork.
    yield* spawn(function* () {
      yield* pool.waitFor(agent);
      say(reply, written(agent).content.slice(reply.cutAt));
      reply.written = true;
      reply.wake.add();
    });

    /** When the last clause asked for is due to finish sounding, and how many clauses have been kept. */
    let lastPlayEnd = 0, kept = 0;
    /** What the view is told of this turn: whether it thinks, what of it has been kept to be heard, and how it ended. */
    const turnIs = (ended: MeetingTurnEnd | null): Operation<void> =>
      tell({ type: "meeting:turn", agentId: agent.id, thinks: reasons, said: reply.clauses.slice(0, kept).map((clause) => clause.text).join(" "), ended });
    yield* turnIs(null);
    /** Each clause in its turn: the voice is asked for it its first sound before the clause before it is due to end,
     *  and it is kept, the agent's branch taking the fork that holds it, when it is due to begin sounding: once its
     *  first sound can have reached the view, or all of it has, and the clause before it has ended. A barge-in before
     *  then leaves it on the fork, which the turn's end discards, so the conversation never holds a clause the reader
     *  did not hear begin. The agent is then stepped again, for the clause after. The turn is spoken once the last
     *  clause is due to have sounded. When a clause is due to end is reckoned here, from when it was asked for and how
     *  long it is: the view says how far it has played only as each piece of sound ends, which is too late to ask for
     *  the next clause in time. */
    function* spokenOut(): Operation<null> {
      for (let i = 0; ; i++) {
        while (i >= reply.clauses.length) { if (reply.written) break; yield* reply.wake.next(); }
        const clause = reply.clauses[i];
        if (!clause) break;
        const wait = lastPlayEnd - VOICE_FIRST_SOUND_MS - Date.now();
        if (wait > 0) yield* sleep(wait);
        clause.calledAt = Date.now();
        trace({ type: "meeting:clause", n, agentId: agent.id, index: i, step: "asked" });
        // The clause's speech belongs to its turn here: however this ends, nothing of it is still being made after.
        const spoken = yield* scoped(function* () {
          const speaking = yield* spawn(() => stream.speak(clause.text));
          yield* race([speaking, sleep(VOICE_FIRST_SOUND_MS)]);
          const due = lastPlayEnd - Date.now();
          if (due > 0) yield* sleep(due);
          try {
            yield* pool.keep(agent);
          } catch (error) {
            // The pool has ended this agent meanwhile: nothing more of it is said, and what it was saying goes.
            if (!(error instanceof FastForwardRefused)) throw error;
            yield* speaking.halt();
            yield* stream.hush();
            return null;
          }
          kept = i + 1;
          trace({ type: "meeting:clause", n, agentId: agent.id, index: i, step: "kept" });
          yield* turnIs(null);
          // Once the call is answered, a turn is speaking from its first clause kept. Until then the call rings,
          // and it is answered when the page says the greeting has sounded.
          if (i === 0 && pickedUp) yield* tell({ type: "meeting:participant", participant: "agent", doing: "speaking" });
          return yield* speaking;
        });
        if (!spoken) break;
        clause.sentAt = Date.now();
        trace({ type: "meeting:clause", n, agentId: agent.id, index: i, step: "sent", requestId: spoken.requestId, startSample: spoken.startSample, endSample: spoken.endSample });
        clause.secs = (spoken.endSample - spoken.startSample) / (stream.tracks.get(spoken.track)?.sampleRate ?? 24_000);
        // It starts sounding once the clause before it has ended, and no sooner than its first sound can reach the view.
        const start = Math.max(lastPlayEnd, Math.min(clause.sentAt, clause.calledAt + VOICE_FIRST_SOUND_MS));
        lastPlayEnd = start + clause.secs * 1000;
      }
      const left = lastPlayEnd - Date.now();
      if (left > 0) yield* sleep(left);
      return null;
    }
    const speaking = yield* spawn(spokenOut);
    const bargedAt = yield* race([barged.operation, speaking]);
    bargeIn = null;
    if (bargedAt !== null) {
      trace({ type: "meeting:bargeIn", n, agentId: agent.id, hearing: lastBargeHearing, clausesKept: kept });
      // The reader is talking: nothing more is spoken, what the view still had of the agent's voice is dropped, and
      // the clause written ahead, which the reader never heard begin, is pruned.
      yield* speaking.halt();
      yield* stream.hush();
    }

    let outcome: Record<string, unknown>;
    // A turn is dropped whole when the reader went on talking before any of the reply was due to sound, whether
    // its agent was still writing or had finished, so the conversation never holds a turn nobody heard answered:
    // what the reader said in it is carried into the next one, and what a sub-agent found is said when there is
    // room to. Its agent is pruned: what it wrote is not kept. A turn talked over once some of it had sounded is
    // kept with what was heard, whatever it answered: what it was asked stays in the conversation whole, all of a
    // sub-agent's findings included, so the agent can go on from where the reader stopped it.
    if (bargedAt !== null && kept === 0) {
      yield* pool.prune(agent);
      outcome = { kept: "dropped" };
    } else {
      // The turn is over: the spine takes what the agent's branch holds, which is the turn as it was asked and
      // every clause that was kept. The clause written ahead goes with its fork. A turn that was not talked over
      // keeps once more first: one that ended on its call holds the call and its result on its fork, past its last
      // clause, and they join the conversation with it.
      if (bargedAt === null) {
        try {
          yield* pool.keep(agent);
        } catch (error) {
          if (!(error instanceof FastForwardRefused)) throw error;
        }
      }
      const began = performance.now();
      try {
        const moved = yield* pool.fastForwardSpine(agent);
        introduced = true;
        outcome = { kept: "fast-forward", ms: +(performance.now() - began).toFixed(2), spineMoved: moved };
      } catch (error) {
        outcome = { kept: false, why: error instanceof Error ? error.message : String(error) };
      }
    }
    try { yield* pool.evictOldMedia(6); }
    catch (error) { if (!(error instanceof EvictionRefused)) throw error; }
    owed = owesEnding(owed, { kept: outcome.kept === "fast-forward", cut: bargedAt !== null && kept > 0 });
    replies.delete(agent.id);
    askedIn.delete(agent.id);
    pickUp("nothing said");
    yield* tell({ type: "meeting:participant", participant: "agent", doing: "listening" });

    const ms = (then: number | undefined): number | null => (then ? then - heardAt : null);
    const endedAs = outcome.kept === "dropped" ? "dropped" : outcome.kept === "fast-forward" ? "fastForwarded" : "notKept";
    trace({ type: "meeting:turnEnded", n, agentId: agent.id, outcome: endedAs, ...(endedAs === "notKept" ? { why: String(outcome.why ?? "") } : {}), barged: bargedAt !== null, clausesKept: kept });
    yield* turnIs(endedAs !== "fastForwarded" ? "dropped" : bargedAt !== null ? "cut" : "kept");
    return outcome.kept === "dropped";
  }

  /** A sub-agent has stopped for good: what came of its task waits to be said, unless the task was stopped. */
  function* worked(n: number, final: Agent): Operation<void> {
    const task = delegated.get(n);
    if (!task) return;
    delegated.delete(n);
    const findings = (citedReport.read({ result: final.result }) ?? final.result ?? "").trim();
    // Stopped by the agent that talks, or by the person from the feed: either way it reads as stopped.
    const stopped = task.cancelled || final.failed === "user_cancel";
    record.set(n, { ...record.get(n)!, found: findings });
    if (!task.cancelled) yield* taskIs(n, wordsOf(task), stopped ? "cancelled" : final.failed ? "failed" : "done");
    trace({ type: "meeting:task", task: n, step: "worked", agentId: final.id, ms: Date.now() - task.began, cancelled: task.cancelled, failed: final.failed ?? null, toolCalls: final.toolCallCount, findings: findings.slice(0, 300), sequences: store.available });
    // What a cancelled task had done is dropped: the reader asked for something else.
    if (!stopped) found.push({ task: wordsOf(task), findings: findings || "Nothing came of it.", movedOn: readerTurns > task.askedAt });
  }

  /** A change admission pre-warms the spine without spawning a turn or speaking. */
  function* prewarm(pool: PoolContext, request: PerceptionAdmission): Operation<void> {
    const attention = visual;
    if (!attention || readerEnded || speakingNow || heardSince.length > 0) return;
    const snapshot = request.snapshot;
    const began = Date.now();
    yield* race([
      call(function* () {
        const noteStarted = Date.now();
        const { note, alreadyLiveNote, notedLines } = yield* frameNote(request);
        const noteMs = Date.now() - noteStarted;
        const admitStarted = Date.now();
        const visualAdmission = yield* attention.admitSnapshot(snapshot, note, { alreadyLiveNote });
        const admitMs = Date.now() - admitStarted;
        if (visualAdmission.kind === "admitted" && !visualAdmission.alreadyLive && notedLines) ocrLines.set(snapshot.source, notedLines);
        if (visualAdmission.kind === "admitted") {
          try { yield* pool.evictOldMedia(6); }
          catch (error) { if (!(error instanceof EvictionRefused)) throw error; }
        }
        trace({
          type: "meeting:prewarm",
          requestId: request.id,
          trigger: request.trigger,
          outcome: visualAdmission.kind,
          ...(visualAdmission.kind === "admitted"
            ? { alreadyLive: visualAdmission.alreadyLive, moved: visualAdmission.moved }
            : {}),
          note: visualAdmission.kind === "admitted" && visualAdmission.alreadyLive ? alreadyLiveNote : note,
          ms: Date.now() - began,
          noteMs,
          admitMs,
        });
        return true;
      }),
      call(function* () {
        return yield* scoped(function* () {
          const speech = yield* speechSignal;
          yield* speech.next();
          return false;
        });
      }),
      call(function* () {
        return yield* scoped(function* () {
          const readerEnd = yield* readerEndSignal;
          yield* readerEnd.next();
          return false;
        });
      }),
      call(function* () {
        return yield* scoped(function* () {
          const change = yield* changeSignal;
          yield* change.next();
          return false;
        });
      }),
      ...([...delegated].map(([, task]) => call(function* () {
        yield* pool.waitFor(task.agent);
        return false;
      }))),
    ]);
  }

  const orchestrate: Orchestrator = function* (pool) {
    inPool = pool;
    trace({ type: "meeting:poolOpened", ms: Date.now() - openedAt });
    visual = yield* liveVisualAttention({ pool, store: attachmentsStore });
    // The agent picks up by greeting the person: a turn of the app's own, before anything is heard.
    yield* turn(pool, null, render("meeting.greeting"), 0);
    for (let n = 1; ; n++) {
      // Until the reader has said something or a finding waits to be said, the orchestrator waits on whichever
      // comes first: its wake, or one of the sub-agents at work stopping for good. A sub-agent that stopped while
      // a turn was being spoken is found here at once: waiting on one that is over answers immediately.
      while (heardSince.length === 0 && found.length === 0) {
        if (pendingChange) {
          const request = pendingChange;
          pendingChange = null;
          trace({ type: "meeting:woke", by: "change", requestId: request.id });
          yield* prewarm(pool, request);
          continue;
        }
        trace({ type: "meeting:waiting", for: "reader", tasks: [...delegated.keys()] });
        const first = yield* race([
          call(function* (): Operation<{ over: boolean } | { n: number; final: Agent } | { change: true }> { return { over: (yield* somethingHeard.next()).done === true }; }),
          ...([...delegated].map(([number, task]) => call(function* (): Operation<{ over: boolean } | { n: number; final: Agent } | { change: true }> {
            return { n: number, final: yield* pool.waitFor(task.agent) };
          }))),
          call(function* (): Operation<{ over: boolean } | { n: number; final: Agent } | { change: true }> {
            yield* changeWake.next();
            changeQueued = false;
            return { change: true };
          }),
        ]);
        if ("final" in first) { trace({ type: "meeting:woke", by: "found", task: first.n }); yield* worked(first.n, first.final); }
        else if ("over" in first && first.over) { trace({ type: "meeting:woke", by: "over" }); return; }
        else if ("change" in first) trace({ type: "meeting:woke", by: "change" });
        else trace({ type: "meeting:woke", by: "heard" });
      }
      if (heardSince.length > 0) {
        // The reader first: everything heard since the last turn is one turn, and with it the agent is told what
        // is still being done, so that it can stop a task the reader no longer wants.
        const pieces = heardSince.splice(0);
        readerTurns++;
        const heard = pieces.map((piece) => piece.text.trim()).filter(Boolean).join(" ");
        // What was handed over with it is the run's from now on, and the agent that talks is told what it was.
        const handed = pieces.flatMap((piece) => piece.attachments ?? []);
        if (handed.length > 0) pool.stage(handed);
        for (const root of handed) shared.set(root.digest, root);
        const note = handed.length > 0 ? sharedNote(sources, handed) : "";
        const words = [carried, heard].filter(Boolean).join(" ");
        const said = note && words ? `${note}\n\n${words}` : note || words;
        // Each task still at work, and how long it has been at it: how it is getting on is `read_tasks`'s to tell.
        const running = [...delegated].filter(([, task]) => !task.cancelled && !task.handingIn).map(([number, task]) => ({
          n: number, task: wordsOf(task), seconds: Math.round((Date.now() - task.began) / 1000),
        }));
        const last = pieces[pieces.length - 1]!;
        const span = pieces.every((piece) => piece.track === last.track)
          ? { startSample: Math.min(...pieces.map((piece) => piece.startSample)), endSample: Math.max(...pieces.map((piece) => piece.endSample)) }
          : undefined;
        const dropped = yield* turn(pool, last, running.length > 0 ? render("meeting.turn", { running, said }) : said, n, words, span);
        carried = dropped ? said : "";
      } else {
        // Nobody is talking and something has come back: the agent says what came of it. Talked over before any of
        // it was due to sound, it waits its turn again.
        const done = found.shift()!;
        if (yield* turn(pool, null, render("meeting.found", done), n)) found.unshift(done);
      }
    }
  };

  // What the agent is told a delegated task can reach: each source by the name and the one sentence its ability gives.
  const told = sources.map((source) => ({ name: source.manifest.protocol.name, useWhen: source.manifest.protocol.useWhen }));
  // Who the agent that talks is: the conversation ability, with what a sub-agent can reach, and when the call began,
  // in the app's frame.
  const identity = render("meeting.system", { conversation: renderAgentPreamble(conversation, { sources: told }), ...begun(new Date(openedAt)) });
  trace({ type: "meeting:opened", tools: tools.map((tool) => tool.name), sources: told.map((source) => source.name), warm: session.trunk !== null, sequences: store.available });
  // The spine is what every agent of the call shares: the tools, decoded once, with no words of anyone's, while the
  // call rings. The conversation grows on a fork of it, which adds nothing to it: the greeting, spawned as the pool
  // opens, is told who the agent that talks is, and once it is kept every turn forks below that. A sub-agent forks
  // from the spine, and is told who it is by its own prompt. The fork is pruned with the spine when the call ends.
  yield* withSpine(
    { parent: session.trunk ?? undefined, systemPrompt: "", ...(tools.length > 0 ? { tools } : {}) },
    function* (spine) {
      commonSpine = spine;
      const pool = yield* agentPool({ parent: spine.forkSync(), tools, terminal: report, pruneOnReturn: true, policy, orchestrate });
      trace({ type: "meeting:closed", agents: pool.agents.length, failure: pool.failure?.message ?? null, totalTokens: pool.totalTokens });
    },
  );
}
