/**
 * Pure event → AppState fold: the ONE fold every target shares.
 *
 * Owns what this product decides — where an event lands (a session fact, or
 * the document the run writes into), a document's phases and its birth, and
 * what a spawn is FOR: a source probe, the settling pass, a task named by its
 * key, or an agent tracked without a timeline. The agent records
 * themselves belong to the generic fold (`@lloyal-labs/ui/fold`) — think
 * blocks, tool rows, reports and their terminal transitions live there, and
 * this file only hands it a decision.
 *
 * Emits no side effects and imports nothing from node, so the terminal view,
 * the desktop shell's own fold and the browser page all run it.
 */

import { emptyRoster, foldAgents } from '@lloyal-labs/ui/fold';
import type { AgentRoster, AgentEvent as FoldableAgentEvent } from '@lloyal-labs/ui/fold';
import type { AppState, SessionState, DocState, DocId, AgentRuntime, SynthState } from './state.js';
import { RIG_REPORT, sourceOf, taskIndexOf } from '@lloyal-labs/rig';
import type { Reports } from '@lloyal-labs/rig';
import type { WorkflowEvent } from '../protocol.js';

/** What the generic fold needs to know of how agents hand in: the call that ends a turn is recognised by its
 *  tool's name and is no timeline row, and its text streams from one argument of that call — or from none,
 *  when `field` is null, until the findings are filed. */
const foldsAs = (r: Reports): { terminal: string; terminalField: string | null } =>
  ({ terminal: r.tool, terminalField: r.field });
/** rig's source probes end their turn on rig's own report tool. */
const PROBE = foldsAs(RIG_REPORT);
/** This run's agents, as `research:start` said they hand in. */
const handsIn = (doc: DocState): { terminal: string; terminalField: string | null } => foldsAs(doc.reports ?? RIG_REPORT);

/** Collapse a home-prefixed absolute path for a toast: `~/…`. Hand-written to stay browser-safe — no
 *  `node:os`, no `node:path` — because every target runs this file. Its inverse, `~` expansion for
 *  config input, is genuinely node's and lives in `resolvePath` (`@lloyal-labs/rig/node`). */
function shortPath(p: string): string {
  if (!p) return p;
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  const home = env?.HOME ?? env?.USERPROFILE;
  if (home && (p === home || p.startsWith(home + '/') || p.startsWith(home + '\\'))) return '~' + p.slice(home.length);
  return p;
}

/** The fold returns the same roster when an event changed nothing; so does this. */
const folded = (doc: DocState, r: AgentRoster): DocState => (r === doc.roster ? doc : { ...doc, roster: r });

function replaceAgent(doc: DocState, id: number, patch: (a: AgentRuntime) => AgentRuntime): DocState {
  const existing = doc.roster.agents.get(id);
  if (!existing) return doc;
  const agents = new Map(doc.roster.agents);
  agents.set(id, patch(existing));
  return { ...doc, roster: { ...doc.roster, agents } };
}

// ── the fold ─────────────────────────────────────────────────────

const EMPTY_SYNTH: SynthState = { open: false, agentId: null, done: false, stats: null };

/** Where an event lands. 'session' folds into SessionState; 'run' folds into the document the run owns
 *  (`runDocId`); 'own' has a case of its own in `reduce`, because it names its document or touches more than
 *  one; 'ignored' is folded by nobody here. Total over the wire: an event added to the protocol does not
 *  compile until it is given a route, so none is dropped by omission. */
type Scope = 'session' | 'run' | 'own' | 'ignored';
const SCOPE: Record<WorkflowEvent['type'], Scope> = {
  'voice:capabilities': 'session', 'voice:progress': 'ignored', 'voice:result': 'ignored',
  'voice:error': 'ignored', 'voice:cancelled': 'ignored',
  // an attaching video's conversation with the host belongs to the composer that started it
  'video:capabilities': 'ignored', 'video:progress': 'ignored', 'video:composed': 'ignored',
  'video:error': 'ignored', 'video:cancelled': 'ignored',
  // a live stream's conversation with the host belongs to the control that opened it
  'live:capabilities': 'ignored', 'live:opened': 'ignored', 'live:closed': 'ignored', 'live:error': 'ignored',
  // a meeting's own facts are the session's
  'meeting:open': 'session', 'meeting:closed': 'session', 'meeting:task': 'session',
  'meeting:participant': 'session', 'meeting:thinking': 'session', 'meeting:turn': 'session',
  'query': 'own', 'doc': 'own', 'doc:active': 'own', 'run:aborted': 'own', 'ui:error': 'own',
  'agent:trace': 'ignored', 'host:resources': 'ignored',   // the dev pane folds these itself
  // session facts
  'config:loaded': 'session', 'config:updated': 'session',
  'lexicon:state': 'session',
  'participation:toggled': 'session', 'abilities:state': 'session',
  'corpus:indexed': 'session', 'weights:done': 'session',
  'library:list': 'session', 'library:search': 'session',
  'stats': 'session', 'agent:tick': 'session', // both feed session.pressure
  // the running document
  'plan:start': 'run', 'plan': 'run',
  'preflight:start': 'run', 'preflight:done': 'run',
  'research:start': 'run', 'research:done': 'run',
  'synthesize:start': 'run', 'synthesize:done': 'run',
  'answer': 'run', 'complete': 'run', 'ui:plan_review': 'run', 'ui:clarify': 'run',
  'agent:spawn': 'run', 'agent:produce': 'run', 'agent:tool_call': 'run',
  'agent:tool_retry': 'run', 'agent:tool_result': 'run', 'agent:tool_progress': 'run', 'agent:prefilled': 'run',
  'agent:return': 'run', 'agent:recovered': 'run', 'agent:failed': 'run',
  'agent:done': 'run',
  'run:paused': 'run', 'run:resumed': 'run', 'run:windingDown': 'run',
};

function withDoc(
  state: AppState,
  id: DocId,
  doc: DocState,
  extra: Partial<Pick<AppState, 'activeDocId' | 'runDocId'>>,
): AppState {
  const documents = new Map(state.documents);
  documents.set(id, doc);
  return { ...state, documents, ...extra };
}

/** A document's fields at rest — the ONE place the shape is spelled. A birth, a restore and the
 *  selectors' empty document all start here and change only what they know. */
export function emptyDoc(): DocState {
  return {
    id: '', query: '', attachments: [], mode: null, direct: false, runEffort: null,
    phase: 'done', reading: false, plan: null, revision: null,
    roster: emptyRoster(),
    reconAgentIds: [],
    researchAgentCount: 0, reports: null,
    synth: EMPTY_SYNTH, answer: null, unanswered: null, unsettled: null, exchanges: [], ask: null, asks: 0, askAttachments: [],
    paused: false, closing: false, closedEarly: false, stopped: false,
    pipelineElapsedMs: 0, pipelineResumedAt: null,
  };
}

/** Birth — the only fresh document state in the system. */
function newDoc(ev: Extract<WorkflowEvent, { type: 'query' }>): DocState {
  return {
    ...emptyDoc(),
    id: ev.docId,
    query: ev.query,
    attachments: ev.attachments ?? [],
    direct: !!ev.direct,
    runEffort: ev.effort ?? null,
    phase: 'planning',
    reading: (ev.attachments ?? []).length > 0,
    pipelineResumedAt: Date.now(),
  };
}

/** A warm ask INTO the settled document: the document stands — title, answer,
 *  exchanges, prior agents untouched — only the little run's own state
 *  resets. The doc keeps its birth shape (`direct`). */
function askBranch(doc: DocState, ev: Extract<WorkflowEvent, { type: 'query' }>): DocState {
  return {
    ...doc,
    ask: ev.query,
    askAttachments: (ev.attachments ?? []).map((a) => a.digest),
    runEffort: ev.effort ?? doc.runEffort,
    synth: EMPTY_SYNTH,
    paused: false,
    closing: false,
    pipelineElapsedMs: 0,
    pipelineResumedAt: Date.now(),
  };
}

/** A settled document, whole, from disk. */
function settledDoc(ev: Extract<WorkflowEvent, { type: 'doc' }>): DocState {
  return {
    ...emptyDoc(),
    id: ev.docId,
    query: ev.title,
    attachments: ev.attachments ?? [],
    mode: ev.mode,
    // What the run that WROTE it chose, so a reopened brief wears the dial that wrote it.
    runEffort: ev.effort,
    direct: ev.direct,
    answer: ev.answer,
    unsettled: ev.unsettled ?? null,
    exchanges: ev.exchanges,
  };
}

/** The run stopped short of complete. A doc with a settled answer stands
 *  (its in-flight ask clears); a stillborn doc dies and the canvas falls
 *  back to the picker if it was watching it. */
/** Why an agent's span ended when the reader stopped the run — the inquiry row and the section's rule say so. */
export const READER_STOP = 'reader_stop';

/** The reader stopped the run: every agent still working ends where it stood, and what it was writing is kept
 *  as its draft, so each section shows its text under a rule instead of losing it. Settled agents are untouched. */
function stopRoster(roster: DocState['roster'], now: number): DocState['roster'] {
  const agents = new Map(roster.agents);
  for (const [id, a] of agents) {
    if (a.phase === 'done' || a.phase === 'failed') continue;
    agents.set(id, {
      ...a,
      phase: 'done',
      endedAt: now,
      recovering: false,
      retry: null,
      pendingToolCallId: null,
      currentThinkId: null,
      stopReason: READER_STOP,
      draft: a.contentBuffer || a.draft,
      timeline: a.timeline?.map((t) => (t.kind === 'think' && t.live ? { ...t, live: false, closedAt: now } : t)) ?? null,
    });
  }
  return { ...roster, agents };
}

function abortRun(state: AppState, stopped: boolean): AppState {
  const id = state.runDocId;
  if (id === null) return state;
  const doc = state.documents.get(id);
  if (!doc) return { ...state, runDocId: null };
  // A brief the reader stopped while it wrote stays on the canvas as it stood: the sections, the settling text.
  if (stopped && doc.answer === null && (doc.phase === 'research' || doc.phase === 'synthesizing')) {
    const now = Date.now();
    return withDoc(state, id, {
      ...doc,
      roster: stopRoster(doc.roster, now),
      revision: null,
      paused: false,
      closing: false,
      stopped: true,
      pipelineElapsedMs: doc.pipelineResumedAt ? doc.pipelineElapsedMs + (now - doc.pipelineResumedAt) : doc.pipelineElapsedMs,
      pipelineResumedAt: null,
    }, { runDocId: null });
  }
  // A document with an answer: a settled brief whose follow-up was aborted, or a run stopped after it had filed
  // findings, which the harness said as the answer before the stop. Its agents stop where they stand, and the
  // brief is done, the mark above its answer saying why it was not settled.
  if (doc.answer !== null) {
    const now = Date.now();
    const banked = doc.pipelineResumedAt
      ? doc.pipelineElapsedMs + (now - doc.pipelineResumedAt)
      : doc.pipelineElapsedMs;
    return withDoc(state, id, {
      ...doc,
      roster: stopRoster(doc.roster, now),
      phase: 'done',
      ask: null,
      askAttachments: [],
      revision: null,
      synth: { ...doc.synth, open: false },
      paused: false,
      closing: false,
      pipelineElapsedMs: banked,
      pipelineResumedAt: null,
    }, { runDocId: null });
  }
  const documents = new Map(state.documents);
  documents.delete(id);
  return {
    ...state,
    documents,
    activeDocId: state.activeDocId === id ? null : state.activeDocId,
    runDocId: null,
  };
}

// ── reducer entry ────────────────────────────────────────────────

export function reduce(state: AppState, ev: WorkflowEvent): AppState {
  switch (ev.type) {
    case 'query': {
      const existing = state.documents.get(ev.docId);
      if (existing && !ev.warm)
        // A clarify/change_mode round's re-echo — same identity, nothing
        // wiped, nothing re-born.
        return { ...state, activeDocId: ev.docId, runDocId: ev.docId };
      // A birth, an ask under a settled answer, or the first report of a document that kept none. Each is
      // an ask the document accepted, and the count is how a composer learns its own send landed.
      const doc = ev.warm && existing?.answer ? askBranch(existing, ev) : newDoc(ev);
      return withDoc(state, ev.docId, { ...doc, asks: (existing?.asks ?? 0) + 1 },
        { activeDocId: ev.docId, runDocId: ev.docId });
    }

    case 'doc':
      // Upsert only — activation is doc:active's job. The RUNNING document
      // is the one exception: its live fold state is truer than its disk
      // snapshot (an in-flight ask would be clobbered), so disk never
      // overwrites a running document.
      if (state.runDocId === ev.docId) return state;
      return withDoc(state, ev.docId, settledDoc(ev), {});

    case 'doc:active':
      return { ...state, activeDocId: ev.docId };

    case 'run:aborted':
      return abortRun(state, ev.stopped === true);

    case 'ui:error': {
      // A toast, nothing more. One event, one meaning: abort semantics
      // belong to run:aborted alone — a run that DIES emits both, while a
      // benign failure (a bad config path, a failed search) toasts without
      // touching any document.
      const toastId = state.session.nextToastId + 1;
      return {
        ...state,
        session: {
          ...state.session,
          toast: { id: toastId, message: ev.message, tone: 'error' },
          nextToastId: toastId,
        },
      };
    }
  }

  const scope = SCOPE[ev.type];
  if (scope === 'session') {
    const session = sessionReduce(state.session, ev);
    return session === state.session ? state : { ...state, session };
  }
  if (scope === 'run') {
    // While a meeting is on, the run is the meeting's: its agents' events are its own, and a brief parked beneath
    // the call (a question waiting for its answer) is left as it was, for after.
    if (state.session.meeting) {
      const session = meetingAgents(state.session, ev);
      return session === state.session ? state : { ...state, session };
    }
    const doc = state.runDocId !== null ? state.documents.get(state.runDocId) : undefined;
    if (!doc) return state; // straggler with no run — dropped
    const next = docReduce(doc, ev);
    const out = next === doc ? state : withDoc(state, doc.id, next, {});
    return ev.type === 'complete' ? { ...out, runDocId: null } : out;
  }
  return state;
}

// ── a meeting's agents ───────────────────────────────────────────

const MEETING_AGENT_EVENTS: ReadonlySet<string> = new Set([
  'agent:spawn', 'agent:produce', 'agent:tool_call', 'agent:tool_retry', 'agent:tool_result',
  'agent:return', 'agent:recovered', 'agent:failed', 'agent:done',
]);
/** The task a meeting's agent was spawned for, from the key the meeting gives it; null for the agent that talks. */
const meetingTaskOf = (key: string | undefined): number | null => {
  const numbered = /^task-(\d+)$/.exec(key ?? '');
  return numbered ? Number(numbered[1]) : null;
};
/** Every agent of a meeting keeps a timeline: an agent a task was delegated to, which the feed is drawn from, and
 *  each turn of the agent that talks, whose reasoning and calls its row in the participants shows. */
function meetingAgents(s: SessionState, ev: WorkflowEvent): SessionState {
  const meeting = s.meeting;
  if (!meeting || !MEETING_AGENT_EVENTS.has(ev.type)) return s;
  const roster = foldAgents(meeting.roster, ev as FoldableAgentEvent, {
    spawn: (spawned) => {
      const task = meetingTaskOf(spawned.key);
      return { timeline: true, taskIndex: task, taskDescription: task === null ? null : meeting.tasks[task]?.words ?? null };
    },
    ...PROBE,
  });
  return roster === meeting.roster ? s : { ...s, meeting: { ...meeting, roster } };
}

// ── session facts ────────────────────────────────────────────────

function sessionReduce(s: SessionState, ev: WorkflowEvent): SessionState {
  switch (ev.type) {
    case 'config:loaded':
      return {
        ...s,
        dev: ev.dev ?? s.dev,
        config: ev.config,
      };

    case 'config:updated': {
      const toastId = s.nextToastId + 1;
      // `savedTo: null` = a served session's in-memory patch (nothing on disk);
      // a path = the edge runner persisted to harness.json.
      const message = ev.savedTo === null
        ? 'applied for this session'
        : ev.skipped.length > 0
          ? `saved → ${shortPath(ev.savedTo)} (skipped: ${ev.skipped.join(', ')} — env active)`
          : ev.gitignored
            ? `saved → ${shortPath(ev.savedTo)} (added to .gitignore)`
            : `saved → ${shortPath(ev.savedTo)}`;
      return {
        ...s,
        config: ev.config,
        toast: { id: toastId, message, tone: ev.skipped.length > 0 ? 'warn' : 'success' },
        nextToastId: toastId,
      };
    }

    case 'lexicon:state':
      return { ...s, lexicon: ev.entries };

    case 'voice:capabilities':
      return { ...s, voiceCapabilities: ev.capabilities };

    // a meeting's own facts
    case 'meeting:open':
      return { ...s, meeting: { roster: emptyRoster(), tasks: {}, doing: {}, thinking: false, thinkingOffered: false, turns: {} } };
    case 'meeting:closed':
      return { ...s, meeting: null };
    case 'meeting:task':
      return s.meeting ? { ...s, meeting: { ...s.meeting, tasks: { ...s.meeting.tasks, [ev.task]: { words: ev.words, state: ev.state } } } } : s;
    case 'meeting:participant':
      return s.meeting ? { ...s, meeting: { ...s.meeting, doing: { ...s.meeting.doing, [ev.participant]: ev.doing } } } : s;
    case 'meeting:thinking':
      return s.meeting ? { ...s, meeting: { ...s.meeting, thinking: ev.on, thinkingOffered: ev.offered } } : s;
    case 'meeting:turn':
      return s.meeting ? { ...s, meeting: { ...s.meeting, turns: { ...s.meeting.turns, [ev.agentId]: { thinks: ev.thinks, said: ev.said, ended: ev.ended } } } } : s;

    case 'participation:toggled':
      // Any change to the filter drops a standing toast: whatever it was complaining about, the user has
      // just answered it.
      return { ...s, participation: { ...s.participation, [ev.name]: ev.included }, toast: null };

    case 'abilities:state':
      return { ...s, abilities: ev.abilities, abilitiesKnown: true };

    case 'weights:done':
      // The session is READY — weights loaded, the picker can submit.
      return { ...s, loadingLabel: null, phase: 'ready' };

    case 'corpus:indexed':
      return { ...s, corpusStatus: { fileCount: ev.fileCount, chunkCount: ev.chunkCount } };

    case 'stats':
      return { ...s, pressure: { pct: ev.ctxPct, cellsUsed: ev.ctxPos, nCtx: ev.ctxTotal } };

    case 'agent:tick':
      return {
        ...s,
        pressure: {
          pct: ev.nCtx > 0 ? Math.round((100 * ev.cellsUsed) / ev.nCtx) : 0,
          cellsUsed: ev.cellsUsed,
          nCtx: ev.nCtx,
        },
      };

    case 'library:search':
      return { ...s, librarySearch: ev.query ? { query: ev.query, ranked: ev.ranked } : null };

    case 'library:list':
      return { ...s, library: { entries: ev.entries } };

    default:
      return s;
  }
}

// ── the running document ─────────────────────────────────────────

function docReduce(doc: DocState, ev: WorkflowEvent): DocState {
  /** An ask streams beneath a settled document — its phase NEVER leaves
   *  'done'; the run machinery works without moving the canvas. This is the
   *  total rule that lets moment/status be plain tables. */
  const asking = doc.ask !== null;

  switch (ev.type) {
    case 'plan':
      return {
        ...doc,
        plan: {
          intent: ev.intent,
          tasks: ev.tasks,
          clarifyQuestions: ev.clarifyQuestions,
          tokenCount: ev.tokenCount,
          timeMs: ev.timeMs,
        },
      };

    case 'preflight:start':
      // A new recon pass — clear the run scaffolding, keep the document.
      if (asking) return { ...doc, pipelineResumedAt: Date.now() };
      return {
        ...doc,
        phase: 'discovering',
        roster: emptyRoster(),
        reconAgentIds: [],
        researchAgentCount: 0,
        pipelineResumedAt: Date.now(),
      };

    case 'preflight:done':
      // Discovery is over and the planner speaks next: back to planning, with the probes' timeline cleared so
      // the outline can draft in the view.
      if (asking) return doc;
      return {
        ...doc,
        phase: 'planning',
        roster: emptyRoster(),
        reconAgentIds: [],
        pipelineResumedAt: Date.now(),
      };

    case 'plan:start':
      // A warm ask's synthetic plan must not retitle the document or leave
      // the settled canvas — the ask streams beneath it.
      if (asking) return { ...doc, plan: null, pipelineResumedAt: Date.now() };
      // A planner pass (first or re-plan): recon agents vanish here, the
      // planner is A0 again, the accumulator keeps counting. The attachments
      // have been read by now.
      return {
        ...doc,
        phase: 'planning',
        reading: false,
        plan: null,
        revision: null,
        mode: ev.mode === 'flat' ? 'flat' : 'deep',
        roster: emptyRoster(),
        reconAgentIds: [],
        researchAgentCount: 0,
        pipelineResumedAt: Date.now(),
      };

    case 'ui:plan_review': {
      // Pause the pipeline timer — the user is dwelling, not the machine.
      const accrued = doc.pipelineResumedAt
        ? doc.pipelineElapsedMs + (Date.now() - doc.pipelineResumedAt)
        : doc.pipelineElapsedMs;
      return { ...doc, phase: 'plan_review', revision: ev.revision, pipelineElapsedMs: accrued, pipelineResumedAt: null };
    }

    case 'ui:clarify':
      // The planner asked and the round is armed: the composer takes the answer, at this revision.
      return { ...doc, phase: 'clarifying', revision: ev.revision };

    case 'research:start':
      return {
        ...doc,
        phase: asking ? doc.phase : 'research',
        mode: ev.mode === 'flat' ? 'flat' : 'deep',
        // Authoritative fork count — derived harness-side from plan.tasks
        // BEFORE the pool spawns; the renderer's plan can be empty/late.
        researchAgentCount: ev.agentCount,
        reports: ev.reports,
        pipelineResumedAt: Date.now(),
      };

    case 'research:done':
      return asking ? doc : { ...doc, phase: 'synthesizing' };

    case 'synthesize:start':
      return {
        ...doc,
        phase: asking ? doc.phase : 'synthesizing',
        synth: { open: true, agentId: null, done: false, stats: null },
      };

    case 'synthesize:done':
      return {
        ...doc,
        synth: {
          ...doc.synth,
          open: false,
          done: true,
          stats: {
            tokens: ev.tokenCount,
            toolCalls: ev.toolCallCount,
            ppl: ev.ppl,
            timeMs: ev.timeMs,
          },
        },
      };

    case 'answer':
      // A warm ask's answer lands as a new exchange beneath the document — the root answer is never overwritten.
      // A null answer is an ask that found nothing: the exchange records the question with no body, so the view
      // can say so where the answer would be; nothing else is kept.
      if (doc.ask !== null) {
        return {
          ...doc,
          exchanges: [...doc.exchanges, {
            question: doc.ask, body: ev.text, attachments: doc.askAttachments,
            ...(ev.unanswered ? { unanswered: ev.unanswered } : {}),
          }],
          ask: null,
          askAttachments: [],
        };
      }
      // The answer supersedes the settling pass, however that pass ended: a pass that failed after it spawned
      // said no synthesize:done, and what it had written is not the answer.
      return { ...doc, answer: ev.text, unanswered: ev.unanswered ?? null, unsettled: ev.unsettled ?? null, synth: { ...doc.synth, open: false } };

    case 'complete': {
      // Settled — bank the last active slice and freeze the timer.
      const accrued = doc.pipelineResumedAt
        ? doc.pipelineElapsedMs + (Date.now() - doc.pipelineResumedAt)
        : doc.pipelineElapsedMs;
      return {
        ...doc,
        phase: 'done',
        revision: null,
        paused: false,
        closing: false,
        pipelineElapsedMs: accrued,
        pipelineResumedAt: null,
      };
    }

    case 'run:paused': {
      // Bank the timer so a held span never counts as time spent.
      const accrued = doc.pipelineResumedAt
        ? doc.pipelineElapsedMs + (Date.now() - doc.pipelineResumedAt)
        : doc.pipelineElapsedMs;
      return { ...doc, paused: true, pipelineElapsedMs: accrued, pipelineResumedAt: null };
    }
    case 'run:resumed':
      return { ...doc, paused: false, pipelineResumedAt: Date.now() };
    case 'run:windingDown':
      return { ...doc, closing: true, closedEarly: true };

    case 'agent:spawn': {
      // A pre-flight probe: it keeps a timeline and works no task of the plan; tracked in reconAgentIds so the
      // research column never picks it up. Its key names the source it reads.
      if (doc.phase === 'discovering') {
        return { ...doc, reconAgentIds: [...doc.reconAgentIds, ev.agentId],
          roster: foldAgents(doc.roster, ev, { spawn: () => ({ timeline: true, taskIndex: null, taskDescription: sourceOf(ev.key) }), ...PROBE }) };
      }
      // The settling pass: the one agent spawned while it is open. It keeps a timeline — its deliberation and
      // the answer as it writes it are read from there — and works no task.
      if (doc.synth.open) {
        return { ...doc, synth: { ...doc.synth, agentId: ev.agentId },
          roster: foldAgents(doc.roster, ev, { spawn: () => ({ timeline: true, taskIndex: null }), ...handsIn(doc) }) };
      }
      // Outside research, an agent is tracked by its numbers only. An in-flight ask researches while the doc stays 'done'.
      if (doc.phase !== 'research' && !asking) {
        return folded(doc, foldAgents(doc.roster, ev, { spawn: () => ({ timeline: false, taskIndex: null }), ...handsIn(doc) }));
      }
      // Research: the spawn's key names the task it works. Spawn order says nothing — the pool seats what the
      // context can hold, and a heal is a new agent on the same task — so an agent with no task key is tracked
      // like any other agent outside research: counted, without a timeline.
      const taskIndex = taskIndexOf(ev.key);
      if (taskIndex === null) {
        return folded(doc, foldAgents(doc.roster, ev, { spawn: () => ({ timeline: false, taskIndex: null }), ...handsIn(doc) }));
      }
      const taskDescription = doc.plan?.tasks[taskIndex]?.description ?? null;
      const dependencyHint = doc.mode === 'deep' && taskIndex > 0 ? `builds on Task ${taskIndex}` : null;
      const roster = foldAgents(doc.roster, ev, { spawn: () => ({ timeline: true, taskIndex, taskDescription, dependencyHint }), ...handsIn(doc) });
      return { ...doc, roster };
    }

    case 'agent:produce': {
      // Planner stream: the outline drafts itself in the view — the planner's grammar JSON accumulates so a
      // renderer can lift task descriptions as they complete (the planner keeps no timeline: the plan grammar
      // opens no think block, and its call is its whole output).
      if (doc.phase === 'planning') {
        const planner = doc.roster.agents.get(ev.agentId);
        if (!planner) return doc;
        return replaceAgent(doc, planner.id, (a) => ({ ...a, tokenCount: ev.tokenCount, contentBuffer: a.contentBuffer + ev.text }));
      }
      // Everything else is the fold's: an agent without a timeline is counted and nothing more.
      return folded(doc, foldAgents(doc.roster, ev, doc.phase === 'discovering' ? PROBE : handsIn(doc)));
    }

    case 'agent:tool_call':
    case 'agent:tool_retry':
    case 'agent:tool_result':
    case 'agent:return':
    case 'agent:recovered':
    case 'agent:failed':
    case 'agent:done':
      return folded(doc, foldAgents(doc.roster, ev as FoldableAgentEvent, doc.phase === 'discovering' ? PROBE : handsIn(doc)));

    case 'agent:tool_progress':
      return doc;

    case 'agent:prefilled': {
      // A tool result that carried roots admitted them onto the run: they join the live ask (or the cold brief)
      // as they land, once each — the same roots the meta line books and a reopen restores.
      const roots = ev.attachments ?? [];
      if (roots.length === 0) return doc;
      if (doc.ask !== null) {
        const have = new Set(doc.askAttachments);
        const fresh = roots.map((a) => a.digest).filter((digest) => !have.has(digest));
        return fresh.length > 0 ? { ...doc, askAttachments: [...doc.askAttachments, ...fresh] } : doc;
      }
      const have = new Set(doc.attachments.map((a) => a.digest));
      const fresh = roots.filter((a) => !have.has(a.digest));
      return fresh.length > 0 ? { ...doc, attachments: [...doc.attachments, ...fresh] } : doc;
    }

    default:
      return doc;
  }
}
