/**
 * Everything this app says and hears. `Command` is everything a reader can do, and it is the table of contents
 * of the app: each one has a handler in the brief, the library or rig's settings. `WorkflowEvent` is everything
 * a view is told; a view shows nothing it was not told here.
 *
 * rig owns two vocabularies that sit beside the brief's own: the controls of a live run (`RunCommand`) and
 * settings (`SettingsCommand`, `SettingsEvent`). Node-free, so a view imports this without importing the engine.
 */
import type { LiveCommand, LiveEvent, VideoCommand, VideoEvent, VoiceCommand, VoiceEvent } from "@lloyal-labs/binding";
import type { AgentEvent } from "@lloyal-labs/lloyal-agents";
import type { HostResourcesEvent } from "@lloyal-labs/rig";
import type { Descriptor } from "@lloyal-labs/media";
import type { PlanIntent, Reports, ResearchTask, RunCommand, SettingsCommand, SettingsEvent } from "@lloyal-labs/rig";
import type { Config, Origin } from "./config.js";
import type { Effort } from "./harness/budgets.js";

/** One brief's identity — the SAME string names the fold's document, the browser route
 *  (`/brief/:docId`) and the folder on disk. ISO stamp then a UUID: sortable, URL-safe. */
export type DocId = string;

/** 'deep' is chain-shaped research (each inquiry builds on the last); 'flat' is parallel. */
export type Mode = "flat" | "deep";

/** Why a run ended with no answer, when it can say: `no_room` when the context was too full for an agent to
 *  start. Absent, the inquiries ran and found nothing to settle. */
export type Unanswered = "no_room";

/** Why an answer is the inquiries' findings as they were written, not one settled answer: `no_room` when the
 *  context had no room left for the agent that settles them; `failed` when the run ended before they could be
 *  settled, by a failure after some inquiries had finished. */
export type Unsettled = "no_room" | "failed";

/** Said above an answer that is the inquiries' findings as they were written, not one settled answer: one
 *  sentence for each reason. */
export const UNSETTLED: Record<Unsettled, string> = {
  no_room: "These are the inquiries' findings as they were written: the context had no room left to settle them into one answer.",
  failed: "These are the inquiries' findings as they were written: the run ended before they could be settled into one answer.",
};

/** An answer as it leaves the app (the saved report, the terminal, a copy or a download), saying it was not
 *  settled when it was not. The canvas sets the same sentence in its own style. */
export const answerText = (body: string, unsettled: Unsettled | null | undefined): string =>
  unsettled ? `> ${UNSETTLED[unsettled]}\n\n${body}` : body;

/** The findings as they were written, as an answer: each inquiry's under its task, in plan order; one that
 *  found nothing is left out. What an unsettled brief shows, and what a run still being written has so far. */
export const findingsAsWritten = (inquiries: readonly { task: string; findings: string }[]): string =>
  inquiries.flatMap(({ task, findings }) => (findings.trim() ? [`## ${task}\n\n${findings.trim()}`] : [])).join("\n\n");

/** One brief on disk — a library row: settled, ended incomplete, or being written. `path` is the brief's record, which is what a delete names back. */
export interface LibraryEntry {
  path: string;
  docId: DocId;
  title: string;
  savedAt: string;
  mode: Mode;
  /** What wrote it: a brief reopened months later must not wear the reader's current dial. */
  effort: Effort;
  direct: boolean;
  /** The brief carried images — its record names their roots. */
  hasMedia: boolean;
  /** What the row is, one value: `unsaved`, the run whose writing just started, on the shelf with nothing on disk yet;
   *  `writing`, the run in progress with its checkpoint saved; `settled`; or `incomplete`, ended short of
   *  settling, with the reason on the brief itself. Opening an unsaved or writing row returns to the canvas. */
  state: BriefState;
}

export type BriefState = "unsaved" | "writing" | "settled" | "incomplete";

/** A settled brief read whole from its folder: the report and every exchange beside it, in order. */
export interface Thread {
  docId: DocId;
  title: string;
  body: string;
  /** Root manifest digests the report recorded. */
  attachments: string[];
  exchanges: { question: string; body: string; attachments: string[] }[];
  /** The run's own choices, as its record says. */
  mode: Mode;
  effort: Effort;
  direct: boolean;
  /** The whole conversation as one text — what a restore commits to the trunk. */
  thread: string;
  /** Present when the answer is the inquiries' findings as written, not one settled answer. */
  unsettled?: Unsettled;
}

/** The terminal event's stats payload. Everything optional: research fills its
 *  fields, a passthrough its own. */
export interface CompleteData {
  intent?: string;
  planTokens?: number;
  agentTokens?: number;
  synthTokens?: number;
  /** The settling pass's perplexity, when there was one. */
  synthPpl?: number;
  passthroughTokens?: number;
  totalToolCalls?: number;
  agentCount?: number;
  wallTimeMs?: number;
  planMs?: number;
  researchMs?: number;
  synthMs?: number;
  passthroughMs?: number;
}

// ── Commands ─────────────────────────────────────────────────────

/** The revision names the planning round the interface saw; a stale one is refused with a toast. */
export type BriefCommand =
  | {
      type: "submit_query";
      query: string;
      mode: Mode;
      /** The question IS the plan: one agent answers with every source's tools registered. */
      skipPlanner?: boolean;
      /** ROOT descriptors for content already admitted over the content plane — never bytes.
       *  Untrusted: a claim about content, checked by `admitted` before anything moves. */
      attachments?: Descriptor[];
    }
  | { type: "submit_clarification"; revision: number; answer: string }
  | { type: "accept_plan"; revision: number }
  | { type: "cancel_plan" }
  | { type: "edit_plan"; query: string }
  | { type: "change_mode"; mode: Mode }
  | { type: "update_task_description"; revision: number; index: number; description: string }
  | { type: "add_task"; revision: number; afterIndex: number }
  | { type: "delete_task"; revision: number; index: number }
  | { type: "move_task"; revision: number; from: number; to: number }
  | { type: "toggle_participation"; name: string }
  /** Halt anything live, clear the canvas, return to the picker. */
  | { type: "new_run" }
  /** Navigate the canvas to a brief — view-only, legal during runs. Null is the picker. */
  | { type: "open_doc"; docId: DocId | null };

export type LibraryCommand =
  | { type: "library_list" }
  /** Rank the library against a query with the session reranker; empty clears. Ignored while a run is live. */
  | { type: "library_search"; query: string }
  /** Remove a brief's whole folder. Confined to the library. */
  | { type: "library_delete"; path: string };

/** One word transcription should get right, and the spellings it has been heard as instead. */
export interface LexiconEntry {
  term: string;
  /** What speech recognition wrote for the term. Each is replaced by `term` after transcription. */
  heardAs?: string[];
}

export type LexiconCommand =
  | { type: "add_lexicon_term"; term: string; heardAs?: string[] }
  | { type: "remove_lexicon_term"; term: string };

/** What the person asks of the call on now: that its agent think before it answers, or stop. */
export type MeetingCommand = { type: "toggle_thinking" };

export type Command = VoiceCommand | VideoCommand | LiveCommand | BriefCommand | LibraryCommand | RunCommand | LexiconCommand | MeetingCommand | SettingsCommand<Config> | { type: "quit" };

// ── Events ───────────────────────────────────────────────────────

export type BriefEvent =
  | {
      type: "query";
      /** THE echo — the first event of every accepted ask; mints the brief's identity. */
      docId: DocId;
      query: string;
      /** An ask INTO the settled brief this names. */
      warm: boolean;
      /** A direct ask: the question is the plan. */
      direct?: boolean;
      effort?: Effort;
      attachments?: Descriptor[];
    }
  | { type: "plan:start"; query: string; mode: Mode }
  /** The plan as it stands: said when the planner returns it, and again whenever the reader edits it. */
  | { type: "plan"; intent: PlanIntent; tasks: ResearchTask[]; clarifyQuestions: string[]; tokenCount: number; timeMs: number }
  /** The planner asked; this round's `revision` must come back with the answer. */
  | { type: "ui:clarify"; revision: number }
  /** The plan awaits the reader's yes; this round's `revision` must come back with it and with every edit. */
  | { type: "ui:plan_review"; revision: number }
  | { type: "preflight:start"; query: string; abilityCount: number }
  | { type: "preflight:done"; coverage: string; tokens: number; toolCalls: number; timeMs: number }
  /** The writing began. Said by the brief, so it is said whatever writer it was handed; `reports` is how its
   *  inquiries hand in their findings (rig's `Reports`), so the view can read them as they are written. */
  | { type: "research:start"; agentCount: number; mode: Mode; reports: Reports | null }
  | { type: "research:done"; totalTokens: number; totalToolCalls: number; timeMs: number }
  | { type: "synthesize:start" }
  | { type: "synthesize:done"; agentId: number; ppl: number; tokenCount: number; toolCallCount: number; timeMs: number }
  /** The answer, or null when there is none: the inquiries found nothing to settle, or no agent had room to
   *  start (`unanswered`). The ask is over, nothing was invented, committed or kept, and the view says which. */
  | { type: "answer"; text: string | null; unanswered?: Unanswered; unsettled?: Unsettled }
  | { type: "stats"; ctxPct: number; ctxPos: number; ctxTotal: number }
  | { type: "complete"; data: CompleteData }
  /** A settled brief, whole, from disk. Does not activate. */
  | { type: "doc"; docId: DocId; title: string; mode: Mode; effort: Effort; direct: boolean; attachments?: Descriptor[]; answer: string; unsettled?: Unsettled; exchanges: { question: string; body: string; attachments: string[] }[] }
  /** What the canvas shows. Null is the picker. */
  | { type: "doc:active"; docId: DocId | null }
  /** The run stopped short of complete. A stillborn brief dies with it; a settled one stands. */
  /** The run ended without settling. `stopped`: the reader stopped it, and the view keeps what streamed. */
  | { type: "run:aborted"; stopped?: boolean }
  /** Whether a source takes part in the next ask. */
  | { type: "participation:toggled"; name: string; included: boolean }
  /** The session is ready: the model is resident and the abilities are enabled. */
  | { type: "weights:done" };

export type LibraryEvent =
  | { type: "library:list"; entries: LibraryEntry[] }
  /** Report paths ranked against `query`, best first; an empty query clears. */
  | { type: "library:search"; query: string; ranked: string[] }
  /** The corpus ability indexed the library (at boot, and after every settle). */
  | { type: "corpus:indexed"; corpusPath: string; fileCount: number; chunkCount: number };

/** The reader's own words for transcription, whole. A session fact, not document state: the list survives
 *  every brief and edit, and what a view edits is what the next dictation is biased with. */
export type LexiconEvent = { type: "lexicon:state"; entries: LexiconEntry[] };

// ── a meeting's own facts ────────────────────────────────────────
/** Where a delegated task stands. */
export type MeetingTaskState = "delegated" | "cancelled" | "done" | "failed";
/** What a participant of a meeting is doing now, as its tile shows it. An agent is `joining` from the moment the
 *  call is placed until it has picked up: the call rings, and nobody is heard yet. */
export type MeetingDoing = "joining" | "listening" | "thinking" | "speaking";
/** How a turn of the agent that talks ended: kept whole, kept as far as it was heard begin before the person talked
 *  over it, or dropped with nothing of it heard. */
export type MeetingTurnEnd = "kept" | "cut" | "dropped";

/** What the app says of a meeting beside what its agents say of themselves: that one is on; each task it has
 *  delegated, by the number its agent's key carries (`task-<n>`), with the words of the task and where it
 *  stands; what each participant is doing now; and what each said, in the order it was said. A participant is
 *  named as the stream names it: `user` is the person, `agent` the agent they talk to. And of the agent that talks:
 *  whether it thinks before it answers, and whether its model can at all (`offered`), and each of its turns, by its
 *  agent, as far as it has been heard. */
export type MeetingEvent =
  | { type: "meeting:open" }
  | { type: "meeting:closed" }
  | { type: "meeting:task"; task: number; words: string; state: MeetingTaskState }
  | { type: "meeting:participant"; participant: string; doing: MeetingDoing }
  | { type: "meeting:thinking"; on: boolean; offered: boolean }
  | { type: "meeting:turn"; agentId: number; thinks: boolean; said: string; ended: MeetingTurnEnd | null };

export type WorkflowEvent = VoiceEvent | VideoEvent | LiveEvent | AgentEvent | BriefEvent | LibraryEvent | LexiconEvent | SettingsEvent<Config, Origin> | HostResourcesEvent | MeetingEvent;

// ── The small builders ───────────────────────────────────────────

export const docEvent = (thread: Thread, restored: Descriptor[]): Extract<BriefEvent, { type: "doc" }> => ({
  type: "doc",
  docId: thread.docId,
  title: thread.title,
  mode: thread.mode,
  effort: thread.effort,
  direct: thread.direct,
  ...(restored.length > 0 ? { attachments: restored } : {}),
  answer: thread.body,
  ...(thread.unsettled ? { unsettled: thread.unsettled } : {}),
  exchanges: thread.exchanges,
});

export const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A one-shot run the harness could not proceed past — rig's: the boot writes its message and exits with its code. */
export { HarnessExit } from "@lloyal-labs/rig";
