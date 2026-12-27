/**
 * This file is the app: what is installed, what can be configured, and one generator — `harness` — that runs
 * once for each session and lives exactly as long as the session does. Nothing runs at import.
 *
 * To read on, follow `harness`: it puts together the brief (what a reader can do, and what happens when they
 * do), the research the brief is handed (what the model does), and the library (what is kept).
 */
import { createQueue, each, race, spawn, withResolvers } from "effection";
import type { Operation, Signal } from "effection";
import type { SessionContext } from "@lloyal-labs/sdk";
import type { EventBus } from "@lloyal-labs/binding";
import { initializeHarness, Services, useExecution, useVideoCommands, useVoiceCommands, serveCommands, serveDefaults } from "@lloyal-labs/rig";
import type { TranscriptionPolicy } from "@lloyal-labs/rig";
import { settings } from "@lloyal-labs/rig/node";
import { useLiveCommands } from "@lloyal-labs/live";
import type { FrameObservation, LiveStream } from "@lloyal-labs/live";
import { createCorpusAbility } from "@lloyal-labs/corpus-ability";
import { createWebAbility } from "@lloyal-labs/web-ability";
import { createDocumentsAbility } from "@lloyal-labs/documents-ability";
import { createMediaAbility } from "@lloyal-labs/media-ability";
import { createConversationAbility } from "@lloyal-labs/conversation-ability";
import { config } from "./config.js";
import { briefs } from "./harness/brief.js";
import { meetings } from "./harness/meeting.js";   // a spoken turn through a pool
import { openLibrary } from "./harness/library.js";
import type { Command, WorkflowEvent } from "./protocol.js";
import { HarnessExit } from "./protocol.js";
import * as research from "./harness/research.js";
import { openLexicon, replace } from "./user/lexicon.js";
import { fileSettingsStore } from "./user/store.js";
import { lexiconCommands } from "./voice/commands.js";
import { formatTranscript } from "./voice/format.js";
import { OcrCache } from "./harness/ocr-cache.js";
import type { OcrJob } from "./harness/ocr-cache.js";

/** What is installed: the sources a brief can draw on, and the conversation a call is held by. Add one with
 *  `npx lloyal-ai install`, then list it here. */
export const abilities = [createCorpusAbility, createWebAbility, createDocumentsAbility, createMediaAbility, createConversationAbility];
export { config };

/**
 * One session of the app. `ctx` is the resident model, `events` carries everything the reader is shown, and
 * `commands` brings back everything the reader does. The same generator runs in the terminal, the desktop
 * window and the browser; only what is on the other end of `events` and `commands` differs.
 *
 * It is an Effection operation: read `function*` as `async function` and `yield*` as `await`. What it adds is
 * ownership. Everything started below belongs to this call, and is stopped and cleaned up when the session
 * ends, however it ends — there is no teardown to write here.
 */
export function* harness(ctx: SessionContext, events: EventBus<WorkflowEvent>, commands: Signal<Command, void>): Operation<void> {
  // Starts the agent runtime on the model and enables the abilities. What it sets up is ambient for the rest
  // of the session: code further in asks for it (`useWire()`, `Ctx.expect()`) instead of being handed it.
  // `wire` is the one ordered channel to the view; an ability that could not start is said there.
  const { session, wire, runner, registry, store, disabled } = yield* initializeHarness(ctx, events, { abilities, config });
  for (const { name, reason } of disabled) yield* wire.send({ type: "ui:error", message: `${name} ability disabled: ${reason}` });

  // The reader's own words, from `user.json` beside `harness.yml`. Never the developer's schema: every key in
  // `harness.json` is one `src/config.ts` declared, and nothing here can be — the app did not declare it.
  const problems: string[] = [];
  const lexicon = yield* openLexicon(fileSettingsStore(runner.projectRoot, { onProblem: (problem) => problems.push(problem) }));
  if (problems.length > 0) yield* wire.send({ type: "ui:error", message: "Your words could not be read; transcription starts without them." });
  yield* wire.send({ type: "lexicon:state", entries: [...lexicon.entries()] });

  // The three parts. `run` owns whatever long work is live, one operation at a time: a new one waits for the
  // last one's cleanup, and Stop can always reach what is running.
  const run = yield* useExecution();
  // How this app shapes transcribed words, wherever they are transcribed. The bias nudges the decoder; the
  // replacement guarantees the spelling. It runs last, after the optional formatting seam, so nothing downstream
  // can undo it.
  const words = {
    bias: () => {
      const terms = lexicon.terms();
      return terms.length > 0 ? { terms, strength: "hint" } : undefined;
    },
    transcript: function* (heard) {
      const shaped = yield* formatTranscript(heard.text);
      return { ...heard, text: replace(lexicon.entries(), shaped).text };
    },
  } satisfies TranscriptionPolicy;
  const voice = yield* useVoiceCommands({
    wire,
    // Dictation keeps the transcriber's own words beside the app's.
    transcribe: function* (audio) {
      const asr = (yield* Services.get())?.transcription;
      if (!asr) throw new Error("Transcription is not available.");
      const heard = yield* asr.transcribe(audio, words.bias());
      return { ...(yield* words.transcript(heard)), rawText: heard.text };
    },
  });
  const video = yield* useVideoCommands({ wire, config: runner.config, ...words });   // an attached video, composed from its frames and soundtrack
  // A live stream the view opens: the speech service speaks what it is asked to, and what the view's microphone
  // hears is said back as it is heard. A stream the reader is heard on is a meeting. In development every stream
  // is kept, each of its tracks stored as a recording.
  // OCR starts when a screen detail frame arrives and settles into a cache; a turn awaits only its entry, so
  // the image read overlaps capture and speech instead of sitting in front of the reply.
  const ocr = (yield* Services.get())?.ocr;
  // Pending payloads live beside the bounded job cache: at most two observations wait, discarded jobs are pruned
  // before another is admitted, and the cache's teardown hook clears the store with the call. The wake queue
  // carries at most one token, so a slow OCR read cannot accumulate queued observations or wake-ups.
  const pendingOcr = new Map<string, { observation: FrameObservation; job: OcrJob }>();
  const ocrWake = createQueue<void, never>();
  let ocrWakeQueued = false;
  let activeOcr: { job: OcrJob; cancel: () => void } | null = null;
  const cancelOcr = (job?: OcrJob): void => {
    if (activeOcr && (job === undefined || activeOcr.job === job)) activeOcr.cancel();
  };
  const wakeOcr = (): void => {
    if (ocrWakeQueued) return;
    ocrWakeQueued = true;
    ocrWake.add();
  };
  const ocrCache = new OcrCache(
    () => { pendingOcr.clear(); cancelOcr(); },
    (job) => { cancelOcr(job); },
  );
  if (ocr) {
    yield* spawn(function* () {
      for (;;) {
        let taken: { observation: FrameObservation; job: OcrJob } | undefined;
        for (const [digest, queued] of pendingOcr) {
          if (queued.job.discarded) { pendingOcr.delete(digest); continue; }
          pendingOcr.delete(digest);
          taken = queued;
          break;
        }
        if (!taken) {
          const next = yield* ocrWake.next();
          if (next.done) return;
          ocrWakeQueued = false;
          continue;
        }
        const { observation, job } = taken;
        if (job.discarded) { job.resolve(null); continue; }
        const cancelled = withResolvers<null>();
        activeOcr = { job, cancel: () => cancelled.resolve(null) };
        try {
          // Race owns the OCR operation directly: when cancellation wins, race halts the read; a read failure
          // stays inside this catch rather than escaping through a separately spawned child.
          const reading = yield* race([ocr.read(observation.detail), cancelled.operation]);
          activeOcr = null;
          if (reading !== null) ocrCache.complete(job, reading);
        } catch (error) {
          activeOcr = null;
          if (!job.discarded) ocrCache.fail(job, error instanceof Error ? error.message : String(error));
        }
      }
    });
  }
  const calls = meetings({ run, session, ocr: ocrCache });
  const live = yield* useLiveCommands({
    wire, ...words, join: calls.join, ocrDetail: true,
    perception: {
      maxObservations: 128, maxTranscripts: 64, slots: 6, lookbackMs: 2_000,
      admissionPolicy: {
        kind: "change", source: "screen", cooldownMs: 2_000,
        explicit: { lookbackMs: 2_000, slots: 6 },
        explicitBySource: { screen: { lookbackMs: 2_000, slots: 2 } },
      },
      onObservation: (observation) => {
        if (!ocr || observation.source !== "screen") return;
        const job = ocrCache.reserve(observation.detail.digest);
        if (!job) return;
        for (const [digest, queued] of pendingOcr) {
          if (queued.job.discarded) pendingOcr.delete(digest);
        }
        pendingOcr.set(job.digest, { observation, job });
        wakeOcr();
      },
    },
    ...(runner.dev ? { retain: "always" as const } : {}),
  });
  const library = yield* openLibrary(() => runner.config().sources.outputDir, { events, registry, wire, run, abilities });
  const brief = briefs({ session, library, run, wire, config: runner.config, research });   // hand it another planner or writer here
  yield* wire.send({ type: "weights:done" });   // ready: the model is resident and the abilities are enabled

  if (runner.mode === "oneshot") return yield* once(brief, runner.initialQuery);

  // The loop. Each part brings the commands it handles; one command is handled at a time, and no handler waits
  // for the model — it hands the work to `run` and returns — so a Stop is never stuck behind a long answer.
  // What happens when a handler throws, a command has no handler, or the run can no longer be trusted is rig's
  // (`serveDefaults`); what this app gives up on a failed handler is its own: the run in flight.
  if (runner.initialQuery) yield* brief.submit(runner.initialQuery);
  yield* serveCommands<Command>(commands, [brief, library, voice, video, live, calls, lexiconCommands({ wire, lexicon }), settings({ runner, registry, store, wire, abilities, config })],
    serveDefaults({ wire, run, abandon: brief.abortRun }));
}

/** A terminal with nobody at it: one question, no plan review, and the brief's outcome is the exit code. */
function* once(brief: ReturnType<typeof briefs>, query: string | undefined): Operation<void> {
  if (!query) throw new HarnessExit("Non-TTY mode requires --query.", 2);
  // `submit` returns as soon as the run is ACCEPTED, and what it returns is the run. The loop above stops
  // there, which is what keeps it free to take a Stop. Nobody can stop this one, so wait for the run as well:
  // it ends once the brief has settled and everything it started has been cleaned up, and its failure is ours.
  const accepted = yield* brief.submit(query, { review: false });
  if (accepted) yield* accepted;
}
