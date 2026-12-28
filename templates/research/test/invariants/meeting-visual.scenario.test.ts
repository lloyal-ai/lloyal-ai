/**
 * A meeting sees a shared screen: frames reach the live perception window, a turn admits the snapshot onto the
 * spine, and the call continues when the frame group is admitted.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { resource, sleep, until } from "effection";
import type { Subscription } from "effection";
import type { EngineChannel } from "@lloyal-labs/binding";
import type { LiveChannels } from "@lloyal-labs/binding/node";
import { FileAttachmentStore } from "@lloyal-labs/media/node";
import { LiveChannelsCtx, Services } from "@lloyal-labs/rig";
import type { Ocr, Speech, SpeechEdge, Transcriber, TurnDetector } from "@lloyal-labs/rig";
import { harness } from "../../src/app.js";
import { runHarness } from "./harness.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const png = (): Uint8Array => new Uint8Array(fs.readFileSync(path.join(here, "../fixtures/video/frame-00.png")));

function viewEnd(): { channel: EngineChannel; say(message: unknown): void } {
  const listeners = new Set<(message: unknown) => void>();
  const closers = new Set<() => void>();
  let closed = false;
  const channel: EngineChannel = {
    send() {},
    onMessage(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    onClose(listener) { if (closed) { listener(); return () => {}; } closers.add(listener); return () => closers.delete(listener); },
    close() { if (closed) return; closed = true; for (const closer of [...closers]) closer(); },
  };
  return { channel, say: (message) => { for (const listener of [...listeners]) listener(message); } };
}

const voice: Speech = {
  sampleRate: 24_000,
  speak: () => resource<Subscription<Float32Array, { samples: number }>>(function* (provide) {
    let made = 0;
    yield* provide({
      *next() {
        yield* sleep(0);
        if (made === 2) return { done: true, value: { samples: 480 } };
        made += 1;
        return { done: false, value: new Float32Array(240).fill(0.1) };
      },
    });
  }),
};

/** A transcriber that listens, as live's own tests fake one. */
function listening(): Transcriber {
  return {
    limits: { maxBytes: 1, maxDurationSeconds: 1, maxChannels: 1, maxSampleRate: 16_000 },
    bias: "decode",
    transcribe: () => { throw new Error("not a recording"); },
    live: {
      sampleRate: 16_000,
      lead: 0,
      *listen() {
        let heard = 0;
        let speaking = false;
        const held: number[] = [];
        return {
          hear(samples: Float32Array): SpeechEdge[] {
            held.push(...samples);
            const now = samples[0] !== 0;
            const edges = now === speaking ? [] : [now ? { speaking: true, startSample: heard } : { speaking: false, endSample: heard }];
            speaking = now;
            heard += samples.length;
            return edges;
          },
          *read(startSample: number, endSample: number) {
            yield* sleep(0);
            return { text: `words ${startSample}..${endSample}`, language: "en" };
          },
          sound: (startSample: number, endSample: number) => Float32Array.from(held.slice(startSample, endSample)),
        };
      },
    },
  };
}

/** A turn detector sure that every turn has ended. */
const sureTurns: TurnDetector = { sampleRate: 16_000, window: 128_000, *ended() { return 1; } };

test("partial speech during OCR prefill drops the reply and carries the words into the next turn", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meeting-visual-"));
  const store = new FileAttachmentStore(dir);
  const root = store.putAttachment({ representations: [store.putBlob(png(), "image/png")] });
  let handOver: ((stream: string, channel: EngineChannel) => void) | undefined;
  const shell: LiveChannels = { onChannel(listener) { handOver = listener; return () => { handOver = undefined; }; } };
  const view = viewEnd();
  let releaseOcr!: () => void;
  const ocrGate = new Promise<void>((resolve) => { releaseOcr = resolve; });
  const ocr: Ocr = {
    *read() {
      yield* until(ocrGate);
      return { text: "screen text", lines: [{ text: "screen text", score: 0.9 }] };
    },
  };
  const audio = (base: number, after: number, speech: number, quiet: number): void => {
    const pieces = [
      ...Array.from({ length: speech }, () => new Float32Array(1600).fill(1)),
      ...Array.from({ length: quiet }, () => new Float32Array(1600)),
    ];
    pieces.forEach((pcm, i) => setTimeout(() => view.say({ type: "audio", track: "user", startSample: base + i * 1600, pcm }), after + i * 5));
  };
  try {
    const run = await runHarness({
      attachmentStore: store,
      harness: function* (ctx, events, commands) {
        yield* LiveChannelsCtx.set(shell);
        yield* Services.set({ ...((yield* Services.get()) ?? {}), speech: voice, transcription: listening(), "transcription-turn-detection": sureTurns, ocr });
        yield* harness(ctx, events, commands);
      },
      utterances: [
        { kind: "text", text: "Hello, this is the research desk.", inWords: true },
        { kind: "text", text: "I can see the screen.", inWords: true },
      ],
      script: [
        { send: { type: "live:open", requestId: "call-1" } },
        {
          on: (ev) => {
            if (ev.type !== "live:opened") return false;
            handOver?.(ev.stream, view.channel);
            view.say({ type: "track", track: "user", participant: "user", sampleRate: 16_000 });
            view.say({ type: "track", track: "screen", participant: "user", sampleRate: 1000, kind: "video", source: "screen" });
            view.say({ type: "frames", track: "screen", roots: [root, root], times: [500, 800], detail: root, changedPixels: 100 });
            return true;
          },
        },
        {
          on: (ev) => {
            if (ev.type !== "meeting:participant" || ev.participant !== "agent" || ev.doing !== "listening") return false;
            // Initial speech ends and triggers the screen turn, which waits at the blocked OCR read.
            audio(0, 0, 9, 8);
            // A correction starts while OCR is still blocking, then OCR settles before the correction's final heard.
            audio(17 * 1600, 100, 9, 8);
            setTimeout(releaseOcr, 125);
            return true;
          },
        },
        { on: (ev) => ev.type === "meeting:turn" && ev.ended === "kept" },
        { on: (ev) => ev.type === "meeting:turn" && ev.ended === "kept" },
      ],
    });
    const started = run.trace.filter((ev) => ev.type === "meeting:turnStarted") as { n?: number; from?: string; said?: string }[];
    assert.equal(started.some((ev) => ev.n === 1), false, "the reply interrupted during prefill never started");
    const next = started.find((ev) => ev.n === 2);
    assert.equal(next?.from, "reader");
    assert.match(String(next?.said), /words 0\.\.14400/, "the original words are preserved");
    assert.match(String(next?.said), /words 27200\.\.41600/, "and the correction follows them");
    assert.equal(run.trace.filter((ev) => ev.type === "meeting:prewarm").length, 0, "prewarm cancelled on speech");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a screen frame group is admitted into the meeting and the call continues", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meeting-visual-"));
  const store = new FileAttachmentStore(dir);
  const root = store.putAttachment({ representations: [store.putBlob(png(), "image/png")] });
  let handOver: ((stream: string, channel: EngineChannel) => void) | undefined;
  const shell: LiveChannels = { onChannel(listener) { handOver = listener; return () => { handOver = undefined; }; } };
  const view = viewEnd();
  let observationReady!: () => void;
  const observed = new Promise<void>((resolve) => { observationReady = resolve; });
  const fakeOcr: Ocr = {
    *read() {
      observationReady();
      return { text: "", lines: [] };
    },
  };
  try {
    const run = await runHarness({
      attachmentStore: store,
      harness: function* (ctx, events, commands) {
        yield* LiveChannelsCtx.set(shell);
        yield* Services.set({ ...((yield* Services.get()) ?? {}), speech: voice, ocr: fakeOcr });
        yield* harness(ctx, events, commands);
      },
      utterances: [
        { kind: "text", text: "Hello, how can I help you today?", inWords: true },
        { kind: "text", text: "I can see the screen.", inWords: true },
      ],
      script: [
        { send: { type: "live:open", requestId: "call-1" } },
        {
          on: (ev) => {
            if (ev.type !== "live:opened") return false;
            handOver?.(ev.stream, view.channel);
            view.say({ type: "track", track: "user", participant: "user", sampleRate: 16_000 });
            view.say({ type: "track", track: "screen", participant: "user", sampleRate: 1000, kind: "video", source: "screen" });
            view.say({ type: "audio", track: "user", startSample: 0, pcm: new Float32Array(32_000) });
            view.say({ type: "frames", track: "screen", roots: [root, root], times: [1000, 2000], detail: root, changedPixels: 100 });
            // Wait until the frame observation has reached OCR, so the utterance's snapshot is guaranteed to include it.
            void observed.then(() => view.say({ type: "write", track: "user", text: "What do you see?" }));
            return true;
          },
        },
        { on: (ev) => ev.type === "meeting:turn" && ev.ended === "kept" },
        { on: (ev) => ev.type === "meeting:turn" && ev.ended === "kept" },
      ],
    });
    const admissions = run.trace.filter((ev) => ev.type === "perception:admission") as { requestId?: string; trigger?: { kind?: string }; observationIds?: string[] }[];
    assert.deepEqual(admissions.map((a) => a.trigger?.kind).sort(), ["change", "utterance"]);
    assert.ok(admissions.every((a) => a.observationIds?.length === 1));
    const prewarms = run.trace.filter((ev) => ev.type === "meeting:prewarm") as { outcome?: string }[];
    assert.equal(prewarms.length, 0, "the utterance admission cleared the older queued change");
    assert.ok(prewarms.every((p) => p.outcome === "admitted"));
    const visuals = run.trace.filter((ev) => ev.type === "meeting:visual") as { outcome?: string; observations?: unknown[]; requestId?: string }[];
    assert.equal(visuals.length, 1);
    assert.equal(visuals[0]?.outcome, "admitted");
    assert.equal(visuals[0]?.observations?.length, 1);
    assert.equal(visuals[0]?.requestId, admissions.find((a) => a.trigger?.kind === "utterance")?.requestId);
    assert.ok(run.trace.some((ev) => ev.type === "spine:closedTurn"));
    assert.equal(run.events.filter((ev) => ev.type === "ui:error").length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A screen change while the reader is idle prewarms the spine silently and starts no speaking turn. */
test("an idle screen change prewarms without starting a speaking turn", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meeting-visual-"));
  const store = new FileAttachmentStore(dir);
  const root = store.putAttachment({ representations: [store.putBlob(png(), "image/png")] });
  let handOver: ((stream: string, channel: EngineChannel) => void) | undefined;
  const shell: LiveChannels = { onChannel(listener) { handOver = listener; return () => { handOver = undefined; }; } };
  const view = viewEnd();
  let releaseOcr!: () => void;
  const ocrGate = new Promise<void>((resolve) => { releaseOcr = resolve; });
  let markOcrStarted!: () => void;
  const ocrStarted = new Promise<void>((resolve) => { markOcrStarted = resolve; });
  const ocr: Ocr = {
    *read() {
      markOcrStarted();
      yield* until(ocrGate);
      return { text: "screen text", lines: [{ text: "screen text", score: 0.9 }] };
    },
  };
  let halt!: () => Promise<void>;
  let markPrefillDone!: () => void;
  const prefillDone = new Promise<void>((resolve) => { markPrefillDone = resolve; });
  try {
    const runPromise = runHarness({
      attachmentStore: store,
      harness: function* (ctx, events, commands) {
        yield* LiveChannelsCtx.set(shell);
        yield* Services.set({ ...((yield* Services.get()) ?? {}), speech: voice, ocr });
        yield* harness(ctx, events, commands);
      },
      utterances: [{ kind: "text", text: "Hello, this is the research desk.", inWords: true }],
      instrument: (ctx) => {
        const original = ctx._storePrefillMultimodal.bind(ctx);
        ctx._storePrefillMultimodal = async (...args) => {
          const result = await original(...args);
          markPrefillDone();
          return result;
        };
      },
      script: [
        { send: { type: "live:open", requestId: "call-1" } },
        {
          on: (ev) => {
            if (ev.type !== "live:opened") return false;
            handOver?.(ev.stream, view.channel);
            view.say({ type: "track", track: "user", participant: "user", sampleRate: 16_000 });
            view.say({ type: "track", track: "screen", participant: "user", sampleRate: 1000, kind: "video", source: "screen" });
            view.say({ type: "frames", track: "screen", roots: [root, root], times: [1000, 2000], detail: root, changedPixels: 100 });
            return true;
          },
        },
        { on: () => false },
      ],
      controls: (c) => { halt = c.halt; },
    });
    await ocrStarted;
    releaseOcr();
    await Promise.race([
      prefillDone,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("prewarm did not finish")), 2_000)),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await halt();
    const run = await runPromise;
    const prewarms = run.trace.filter((ev) => ev.type === "meeting:prewarm") as { outcome?: string }[];
    assert.equal(prewarms.length, 1, "the idle change prewarmed");
    assert.equal(prewarms[0]?.outcome, "admitted");
    assert.equal(run.trace.filter((ev) => ev.type === "meeting:turnStarted" && (ev as { n?: number }).n !== 0).length, 0, "prewarm started no speaking turn");
    assert.equal(run.trace.filter((ev) => ev.type === "meeting:visual").length, 0, "no utterance admission was needed");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Reader track end cancels a prewarm blocked on OCR and ends the meeting. */
test("ending the reader track cancels a blocked prewarm and ends the meeting", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meeting-visual-"));
  const store = new FileAttachmentStore(dir);
  const root = store.putAttachment({ representations: [store.putBlob(png(), "image/png")] });
  let handOver: ((stream: string, channel: EngineChannel) => void) | undefined;
  const shell: LiveChannels = { onChannel(listener) { handOver = listener; return () => { handOver = undefined; }; } };
  const view = viewEnd();
  let markOcrStarted!: () => void;
  const ocrStarted = new Promise<void>((resolve) => { markOcrStarted = resolve; });
  const ocr: Ocr = {
    *read() {
      markOcrStarted();
      yield* until(new Promise<void>(() => {}));
      return { text: "screen text", lines: [{ text: "screen text", score: 0.9 }] };
    },
  };
  try {
    const runPromise = runHarness({
      attachmentStore: store,
      harness: function* (ctx, events, commands) {
        yield* LiveChannelsCtx.set(shell);
        yield* Services.set({ ...((yield* Services.get()) ?? {}), speech: voice, ocr });
        yield* harness(ctx, events, commands);
      },
      utterances: [{ kind: "text", text: "Hello, this is the research desk.", inWords: true }],
      script: [
        { send: { type: "live:open", requestId: "call-1" } },
        {
          on: (ev) => {
            if (ev.type !== "live:opened") return false;
            handOver?.(ev.stream, view.channel);
            view.say({ type: "track", track: "user", participant: "user", sampleRate: 16_000 });
            view.say({ type: "track", track: "screen", participant: "user", sampleRate: 1000, kind: "video", source: "screen" });
            view.say({ type: "frames", track: "screen", roots: [root, root], times: [1000, 2000], detail: root, changedPixels: 100 });
            return true;
          },
        },
        { on: (ev) => ev.type === "live:closed" },
      ],
    });
    await ocrStarted;
    view.say({ type: "end", track: "user" });
    const run = await runPromise;
    assert.ok(run.trace.some((ev) => ev.type === "meeting:ended"), "the meeting ended without waiting for OCR");
    assert.equal(run.trace.filter((ev) => ev.type === "meeting:prewarm").length, 0, "blocked prewarm cancelled on reader end");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


/** A completed delegated task interrupts a prewarm blocked on OCR and still delivers its findings. */
test("delegated task completion cancels a blocked prewarm and delivers findings", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meeting-visual-"));
  const store = new FileAttachmentStore(dir);
  const root = store.putAttachment({ representations: [store.putBlob(png(), "image/png")] });
  let handOver: ((stream: string, channel: EngineChannel) => void) | undefined;
  const shell: LiveChannels = { onChannel(listener) { handOver = listener; return () => { handOver = undefined; }; } };
  const view = viewEnd();
  let ocrStarted = false;
  const ocr: Ocr = {
    *read() {
      ocrStarted = true;
      yield* until(new Promise<void>(() => {}));
      return { text: "screen text", lines: [{ text: "screen text", score: 0.9 }] };
    },
  };
  let taskDone = false;
  try {
    const run = await runHarness({
      attachmentStore: store,
      harness: function* (ctx, events, commands) {
        yield* LiveChannelsCtx.set(shell);
        yield* Services.set({ ...((yield* Services.get()) ?? {}), speech: voice, ocr });
        yield* harness(ctx, events, commands);
      },
      utterances: [
        { kind: "text", text: "Hello, this is the research desk.", inWords: true },
        { kind: "tool", text: "", tool: { name: "create_task", args: { tasks: [{ task: "Find plumbers in Caroline Springs", source: "web_research" }] } } },
        { kind: "report", text: "Two plumbers came back.", stallTokens: 1000 },
        { kind: "text", text: "Here is what I found.", inWords: true },
      ],
      script: [
        { send: { type: "live:open", requestId: "call-1" } },
        {
          on: (ev) => {
            if (ev.type !== "live:opened") return false;
            handOver?.(ev.stream, view.channel);
            view.say({ type: "track", track: "user", participant: "user", sampleRate: 16_000 });
            view.say({ type: "track", track: "screen", participant: "user", sampleRate: 1000, kind: "video", source: "screen" });
            return true;
          },
        },
        {
          on: (ev) => {
            if (ev.type !== "meeting:participant" || ev.participant !== "agent" || ev.doing !== "listening") return false;
            view.say({ type: "write", track: "user", text: "Find plumbers" });
            return true;
          },
        },
        {
          on: (ev) => {
            if (ev.type !== "meeting:task" || ev.state !== "delegated") return false;
            view.say({ type: "frames", track: "screen", roots: [root, root], times: [1000, 2000], detail: root, changedPixels: 100 });
            return true;
          },
        },
        {
          on: (ev) => {
            if (ev.type !== "meeting:task" || ev.state !== "done") return false;
            taskDone = true;
            return true;
          },
        },
        { on: (ev) => taskDone && ev.type === "meeting:participant" && ev.participant === "agent" && ev.doing === "speaking" },
      ],
    });
    assert.ok(taskDone, "the completed task reached the reader");
    assert.ok(ocrStarted, "the prewarm was waiting on OCR when the task completed");
    assert.equal(run.trace.filter((ev) => ev.type === "meeting:prewarm").length, 0, "blocked prewarm cancelled on task completion");
    assert.ok(run.trace.some((ev) => ev.type === "meeting:turnStarted" && (ev as { from?: string }).from === "work"), "the finding was said");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Partial speech before a final transcript cancels a prewarm blocked on OCR promptly. */
test("partial speech cancels a blocked prewarm before the final transcript", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meeting-visual-"));
  const store = new FileAttachmentStore(dir);
  const root = store.putAttachment({ representations: [store.putBlob(png(), "image/png")] });
  let handOver: ((stream: string, channel: EngineChannel) => void) | undefined;
  const shell: LiveChannels = { onChannel(listener) { handOver = listener; return () => { handOver = undefined; }; } };
  const view = viewEnd();
  let releaseOcr!: () => void;
  const ocrGate = new Promise<void>((resolve) => { releaseOcr = resolve; });
  let markOcrStarted!: () => void;
  const ocrStarted = new Promise<void>((resolve) => { markOcrStarted = resolve; });
  const ocr: Ocr = {
    *read() {
      markOcrStarted();
      yield* until(ocrGate);
      return { text: "screen text", lines: [{ text: "screen text", score: 0.9 }] };
    },
  };
  let halt!: () => Promise<void>;
  try {
    const runPromise = runHarness({
      attachmentStore: store,
      harness: function* (ctx, events, commands) {
        yield* LiveChannelsCtx.set(shell);
        yield* Services.set({ ...((yield* Services.get()) ?? {}), speech: voice, transcription: listening(), "transcription-turn-detection": sureTurns, ocr });
        yield* harness(ctx, events, commands);
      },
      utterances: [
        { kind: "text", text: "Hello, this is the research desk.", inWords: true },
        { kind: "text", text: "I can see the screen.", inWords: true },
      ],
      script: [
        { send: { type: "live:open", requestId: "call-1" } },
        {
          on: (ev) => {
            if (ev.type !== "live:opened") return false;
            handOver?.(ev.stream, view.channel);
            view.say({ type: "track", track: "user", participant: "user", sampleRate: 16_000 });
            view.say({ type: "track", track: "screen", participant: "user", sampleRate: 1000, kind: "video", source: "screen" });
            view.say({ type: "frames", track: "screen", roots: [root, root], times: [1000, 2000], detail: root, changedPixels: 100 });
            return true;
          },
        },
        { on: () => false },
      ],
      controls: (c) => { halt = c.halt; },
    });
    await ocrStarted;
    // Speech begins, but no quiet tail or final heard arrives yet.
    for (let i = 0; i < 9; i += 1) {
      const startSample = i * 1600;
      setTimeout(() => view.say({ type: "audio", track: "user", startSample, pcm: new Float32Array(1600).fill(1) }), i * 5);
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
    releaseOcr();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await halt();
    const run = await runPromise;
    assert.equal(run.trace.filter((ev) => ev.type === "meeting:prewarm").length, 0, "partial speech cancelled prewarm before final transcript");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


/** Speech arriving while prewarm is waiting on media admission cancels the prewarm promptly. */
test("partial speech cancels a prewarm waiting on media admission", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meeting-visual-"));
  const store = new FileAttachmentStore(dir);
  const root = store.putAttachment({ representations: [store.putBlob(png(), "image/png")] });
  let handOver: ((stream: string, channel: EngineChannel) => void) | undefined;
  const shell: LiveChannels = { onChannel(listener) { handOver = listener; return () => { handOver = undefined; }; } };
  const view = viewEnd();
  const ocr: Ocr = { *read() { return { text: "screen text", lines: [{ text: "screen text", score: 0.9 }] }; } };
  let markPrefillStarted!: () => void;
  const prefillStarted = new Promise<void>((resolve) => { markPrefillStarted = resolve; });
  let releasePrefill!: () => void;
  const prefillGate = new Promise<void>((resolve) => { releasePrefill = resolve; });
  let halt!: () => Promise<void>;
  try {
    const runPromise = runHarness({
      attachmentStore: store,
      harness: function* (ctx, events, commands) {
        yield* LiveChannelsCtx.set(shell);
        yield* Services.set({ ...((yield* Services.get()) ?? {}), speech: voice, transcription: listening(), "transcription-turn-detection": sureTurns, ocr });
        yield* harness(ctx, events, commands);
      },
      utterances: [
        { kind: "text", text: "Hello, this is the research desk.", inWords: true },
        { kind: "text", text: "I can see the screen.", inWords: true },
      ],
      instrument: (ctx) => {
        const original = ctx._storePrefillMultimodal.bind(ctx);
        ctx._storePrefillMultimodal = async (...args) => {
          markPrefillStarted();
          await prefillGate;
          return original(...args);
        };
      },
      script: [
        { send: { type: "live:open", requestId: "call-1" } },
        {
          on: (ev) => {
            if (ev.type !== "live:opened") return false;
            handOver?.(ev.stream, view.channel);
            view.say({ type: "track", track: "user", participant: "user", sampleRate: 16_000 });
            view.say({ type: "track", track: "screen", participant: "user", sampleRate: 1000, kind: "video", source: "screen" });
            view.say({ type: "frames", track: "screen", roots: [root, root], times: [1000, 2000], detail: root, changedPixels: 100 });
            return true;
          },
        },
        { on: () => false },
      ],
      controls: (c) => { halt = c.halt; },
    });
    await prefillStarted;
    for (let i = 0; i < 9; i += 1) {
      const startSample = i * 1600;
      setTimeout(() => view.say({ type: "audio", track: "user", startSample, pcm: new Float32Array(1600).fill(1) }), i * 5);
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
    releasePrefill();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await halt();
    const run = await runPromise;
    assert.equal(run.trace.filter((ev) => ev.type === "meeting:prewarm").length, 0, "partial speech cancelled prewarm during admission");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
