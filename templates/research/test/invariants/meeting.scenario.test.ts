/**
 * A call is a standard feature: the app booted as a released build boots it (the rig's runner is not in
 * development), a shell that hands the engine a channel for the stream the view opens, and the reader's voice sent
 * on it. That stream is a meeting, and the view is told so. What development adds is the call's record: outside it,
 * the stream is not kept.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { resource, sleep } from "effection";
import type { Subscription } from "effection";
import type { EngineChannel } from "@lloyal-labs/binding";
import type { LiveChannels } from "@lloyal-labs/binding/node";
import { LiveChannelsCtx, Services } from "@lloyal-labs/rig";
import type { Speech, SpeechEdge, Transcriber, TurnDetector } from "@lloyal-labs/rig";
import { harness } from "../../src/app.js";
import { runHarness } from "./harness.js";
import type { Step } from "./harness.js";

/** The view's end of a stream's channel, as a shell would hand the engine the other end: what the view says
 *  reaches the engine, and what the engine sends goes to `heard`. */
function viewEnd(heard: (message: unknown) => void = () => {}): { channel: EngineChannel; say(message: unknown): void } {
  const listeners = new Set<(message: unknown) => void>();
  const closers = new Set<() => void>();
  let closed = false;
  const channel: EngineChannel = {
    send(message) { heard(message); },
    onMessage(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    onClose(listener) {
      if (closed) { listener(); return () => {}; }
      closers.add(listener);
      return () => closers.delete(listener);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const closer of [...closers]) closer();
    },
  };
  return { channel, say: (message) => { for (const listener of [...listeners]) listener(message); } };
}

test("outside development, a stream the reader is heard on is a meeting, and the stream is not kept", async () => {
  let handOver: ((stream: string, channel: EngineChannel) => void) | undefined;
  const shell: LiveChannels = { onChannel(listener) { handOver = listener; return () => { handOver = undefined; }; } };
  const view = viewEnd();

  const run = await runHarness({
    // The app's own composition, in a placement whose shell can hand the engine a stream's channel.
    harness: function* (ctx, events, commands) {
      yield* LiveChannelsCtx.set(shell);
      yield* harness(ctx, events, commands);
    },
    script: [
      { send: { type: "live:open", requestId: "call-1" } },
      {
        on: (ev) => {
          if (ev.type !== "live:opened") return false;
          handOver?.(ev.stream, view.channel);
          view.say({ type: "track", track: "user", participant: "user", sampleRate: 16_000 });
          return true;
        },
      },
      { on: (ev) => ev.type === "meeting:open", send: { type: "quit" } },
    ],
  });

  assert.ok(run.events.some((ev) => ev.type === "meeting:open"), "the view was told a meeting is on");
  const opened = run.trace.filter((ev) => ev.type === "stream:opened");
  assert.deepEqual(opened.map((ev) => (ev as { retained?: boolean }).retained), [false], "the stream is kept only in development");
});

/** A voice that makes two pieces of sound for whatever it is asked to say, one a turn of the event loop. */
const PIECE = 480;
const voice: Speech = {
  sampleRate: 24_000,
  speak: () => resource<Subscription<Float32Array, { samples: number }>>(function* (provide) {
    let made = 0;
    yield* provide({
      *next() {
        yield* sleep(0);
        if (made === 2) return { done: true, value: { samples: 2 * PIECE } };
        made += 1;
        return { done: false, value: new Float32Array(PIECE).fill(0.1) };
      },
    });
  }),
};

test("the call rings until the greeting has sounded, and each clause is asked for before its sound is made", async () => {
  let handOver: ((stream: string, channel: EngineChannel) => void) | undefined;
  const shell: LiveChannels = { onChannel(listener) { handOver = listener; return () => { handOver = undefined; }; } };
  /** What happened on the call, in order: the agent's sound reaching the view, the view saying it sounded, and the
   *  meeting saying the agent picked up. */
  const timeline: string[] = [];
  let sounded = 0;
  const view = viewEnd((message) => {
    const sent = message as { type?: string; track?: string; samples?: Float32Array; pcm?: Float32Array };
    if (sent.type !== "audio" || sent.track !== "agent") return;
    timeline.push("sound sent");
    // The page plays each piece as it comes, and says how far it has played once a piece has ended.
    sounded += (sent.pcm ?? sent.samples)?.length ?? PIECE;
    const played = sounded;
    setTimeout(() => { timeline.push("played"); view.say({ type: "played", track: "agent", sample: played }); }, 5);
  });

  const run = await runHarness({
    harness: function* (ctx, events, commands) {
      yield* LiveChannelsCtx.set(shell);
      yield* Services.set({ ...((yield* Services.get()) ?? {}), speech: voice });
      yield* harness(ctx, events, commands);
    },
    // The meeting reads a reply as it is written: the greeting is written a word at a time.
    utterances: [{ kind: "text", text: "Hello, this is the research desk. What can I do for you?", inWords: true }],
    script: [
      { send: { type: "live:open", requestId: "call-1" } },
      {
        on: (ev) => {
          if (ev.type !== "live:opened") return false;
          handOver?.(ev.stream, view.channel);
          view.say({ type: "track", track: "user", participant: "user", sampleRate: 16_000 });
          return true;
        },
      },
      {
        on: (ev) => {
          if (ev.type !== "meeting:participant" || ev.participant !== "agent" || ev.doing === "joining") return false;
          timeline.push(`picked up: ${ev.doing}`);
          return true;
        },
      },
      // The greeting's turn is over once the agent listens: its every step is on the trace.
      { on: (ev) => ev.type === "meeting:participant" && ev.participant === "agent" && ev.doing === "listening" },
    ],
  });

  const pickedUp = timeline.findIndex((step) => step.startsWith("picked up"));
  assert.ok(pickedUp >= 0, `the agent picked up: ${timeline.join(", ")}`);
  assert.equal(timeline[pickedUp], "picked up: speaking", timeline.join(", "));
  assert.ok(timeline.indexOf("played") >= 0 && timeline.indexOf("played") < pickedUp, `the call rang until the greeting sounded: ${timeline.join(", ")}`);

  // The clause is asked for before any of its sound is made, and the request it was spoken as is on its sent step.
  const at = (match: (ev: { type: string; [key: string]: unknown }) => boolean) => run.trace.findIndex((ev) => match(ev as never));
  const clause = (step: string) => (ev: { type: string; [key: string]: unknown }) => ev.type === "meeting:clause" && ev.n === 0 && ev.index === 0 && ev.step === step;
  const firstSound = at((ev) => ev.type === "stream:sent" && (ev.message as { type?: string; track?: string })?.type === "audio" && (ev.message as { track?: string })?.track === "agent");
  assert.ok(at(clause("asked")) >= 0 && firstSound >= 0, "the clause was asked for and sounded");
  assert.ok(at(clause("asked")) < firstSound, "asked before any of its sound was made");
  assert.equal(typeof (run.trace[at(clause("sent"))] as { requestId?: unknown }).requestId, "string", "the request it was spoken as is on its sent step");

  // The agent that talks answers at once until the person asks it to think first: the turn kept says so.
  const kept = run.trace.find((ev) => ev.type === "spine:fastForward") as { enableThinking?: unknown } | undefined;
  assert.equal(kept?.enableThinking, false, "the greeting's turn was written without thinking");
});

/** A transcriber that listens, as live's own tests fake one: a piece of sound whose first sample is not zero is
 *  speech, each edge is placed where its piece began, and a stretch reads as the samples it spans. */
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
            const edges: SpeechEdge[] = now === speaking ? [] : [now ? { speaking: true, startSample: heard } : { speaking: false, endSample: heard }];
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

/** A turn detector sure that every turn has ended: what the person said is over the moment they stop. */
const sureTurns: TurnDetector = { sampleRate: 16_000, window: 128_000, *ended() { return 1; } };

/** A voice that makes two seconds of sound for whatever it is asked to say: long enough to be talked over. */
const longVoice: Speech = {
  sampleRate: 24_000,
  speak: () => resource<Subscription<Float32Array, { samples: number }>>(function* (provide) {
    let made = 0;
    yield* provide({
      *next() {
        yield* sleep(0);
        if (made === 2) return { done: true, value: { samples: 2 * 24_000 } };
        made += 1;
        return { done: false, value: new Float32Array(24_000).fill(0.1) };
      },
    });
  }),
};

/** A call whose greeting the person talks over, `after` ms once it has begun to sound: they talk for 0.9 s, then are
 *  quiet for 0.8 s, a tenth of a second at a time, and what they said is the next turn. The greeting is `greeting`,
 *  by default two clauses, each spoken for two seconds. With `think`, the person turns thinking on as the greeting
 *  begins to sound; with `reasons`, the model's template renders reasoning, as the scripted model's does not.
 *  Resolves once that next turn is over, with the call's trace. */
async function talkedOver(after: number, { think = false, reasons = false, greeting = "Hello, this is the research desk. What can I do for you today?" }: { think?: boolean; reasons?: boolean; greeting?: string } = {}): Promise<Record<string, unknown>[]> {
  let handOver: ((stream: string, channel: EngineChannel) => void) | undefined;
  const shell: LiveChannels = { onChannel(listener) { handOver = listener; return () => { handOver = undefined; }; } };
  let sounded = 0;
  const view = viewEnd((message) => {
    const sent = message as { type?: string; track?: string; pcm?: Float32Array };
    if (sent.type !== "audio" || sent.track !== "agent") return;
    sounded += sent.pcm?.length ?? 0;
    const played = sounded;
    setTimeout(() => view.say({ type: "played", track: "agent", sample: played }), 5);
  });
  const talkOver = (): void => {
    const pieces = [...Array.from({ length: 9 }, () => new Float32Array(1600).fill(1)), ...Array.from({ length: 8 }, () => new Float32Array(1600))];
    pieces.forEach((pcm, i) => setTimeout(() => view.say({ type: "audio", track: "user", startSample: i * 1600, pcm }), after + 1 + i));
  };

  const run = await runHarness({
    harness: function* (ctx, events, commands) {
      yield* LiveChannelsCtx.set(shell);
      yield* Services.set({ ...((yield* Services.get()) ?? {}), speech: longVoice, transcription: listening(), "transcription-turn-detection": sureTurns });
      if (reasons) {
        const format = ctx.formatChatSync.bind(ctx);
        ctx.formatChatSync = (messages, opts) => ({ ...format(messages, opts), supportsThinking: true });
      }
      yield* harness(ctx, events, commands);
    },
    // The meeting reads a reply as it is written: each turn is written a word at a time.
    utterances: [
      { kind: "text", text: greeting, inWords: true },
      { kind: "text", text: "Sure, I can look into that.", inWords: true },
    ],
    script: [
      { send: { type: "live:open", requestId: "call-1" } },
      {
        on: (ev) => {
          if (ev.type !== "live:opened") return false;
          handOver?.(ev.stream, view.channel);
          view.say({ type: "track", track: "user", participant: "user", sampleRate: 16_000 });
          return true;
        },
      },
      // The greeting has begun to sound: the person talks over it.
      { on: (ev) => { if (ev.type !== "meeting:participant" || ev.doing !== "speaking") return false; talkOver(); return true; } },
      ...(think ? [{ send: { type: "toggle_thinking" } as const }] : []),
      // The next turn begins, and is over once the agent listens again.
      { on: (ev) => ev.type === "meeting:participant" && ev.doing === "thinking" },
      { on: (ev) => ev.type === "meeting:participant" && ev.doing === "listening" },
    ],
  });
  return run.trace as unknown as Record<string, unknown>[];
}

const turnOf = (trace: Record<string, unknown>[]) => {
  const started = (n: number) => trace.find((e) => e.type === "meeting:turnStarted" && e.n === n);
  return {
    started,
    ended: (n: number) => trace.find((e) => e.type === "meeting:turnEnded" && e.n === n),
    keptAs: (n: number) => trace.find((e) => e.type === "spine:fastForward" && e.agentId === started(n)?.agentId),
  };
};

/** What the view was told of thinking, each time it was told. */
const thinkingTold = (trace: Record<string, unknown>[]) =>
  trace.flatMap((e) => (e.type === "meeting:told" && (e.event as { type?: string })?.type === "meeting:thinking" ? [e.event as { on: boolean; offered: boolean }] : []))
    .map(({ on, offered }) => ({ on, offered }));

test("the agent that talks answers at once until the person turns thinking on, and the view is told each time", async () => {
  const trace = await talkedOver(0, { think: true, reasons: true });
  const { keptAs } = turnOf(trace);
  assert.equal(keptAs(0)?.enableThinking, false, "the greeting was written before thinking was turned on");
  assert.equal(keptAs(1)?.enableThinking, true, "the turn after was written thinking first");
  assert.deepEqual(thinkingTold(trace), [{ on: false, offered: true }, { on: true, offered: true }], "the view was told it was off as the call began, then on");
});

test("thinking is not offered on a model that cannot reason, and turning it on changes nothing", async () => {
  const trace = await talkedOver(0, { think: true });
  const { keptAs } = turnOf(trace);
  assert.equal(keptAs(1)?.enableThinking, false, "the turn after was written as every turn is");
  assert.deepEqual(thinkingTold(trace), [{ on: false, offered: false }], "told once that it is not offered, and nothing after");
});

test("a turn talked over and kept leaves the next turn to close it with the cut ending", async () => {
  const { started, ended, keptAs } = turnOf(await talkedOver(0));
  assert.equal(ended(0)?.barged, true, "the greeting was talked over");
  assert.equal(ended(0)?.outcome, "fastForwarded", "and kept, with what was spoken of it");
  assert.equal(started(1)?.from, "reader", "the person's words were the next turn");
  assert.equal(keptAs(0)?.ending, undefined, "the cut turn writes no ending of its own");
  assert.equal(keptAs(1)?.ending, "…", "the next turn closed the cut one with the ending");
});

test("a clause the voice was asked for, talked over before it was due to sound, is not kept", async () => {
  // Cut in near the end of the greeting's first clause: the voice has been asked for the second, which is due to
  // begin once the first has ended.
  const trace = await talkedOver(1750);
  const { ended, keptAs } = turnOf(trace);
  const at = (match: (e: Record<string, unknown>) => boolean): number => trace.findIndex(match);
  const askedForSecond = at((e) => e.type === "meeting:clause" && e.n === 0 && e.index === 1 && e.step === "asked");
  const barged = at((e) => e.type === "meeting:bargeIn" && e.n === 0);
  assert.ok(askedForSecond >= 0 && askedForSecond < barged, "the person cut in after the voice was asked for the second clause");
  assert.equal(ended(0)?.outcome, "fastForwarded", "the greeting was kept, with what was spoken of it");
  assert.equal(ended(0)?.clausesKept, 1, "one clause had begun to sound");
  const held = ((keptAs(0)?.records as { kind: string; text?: string }[] | undefined) ?? []).map((r) => r.text ?? "").join("");
  assert.match(held, /research desk/, "the conversation holds the clause that sounded");
  assert.doesNotMatch(held, /today/, "and not the one the person never heard");
});

test("the agent that talks is told the day and the time the call began, by this machine's clock", async () => {
  const trace = await talkedOver(0);
  const greeting = trace.find((e) => e.type === "prompt:format" && e.role === "agentSuffix" && String(e.messages).includes('"role":"system"'));
  const system = (JSON.parse(String(greeting?.messages ?? "[]")) as { role: string; content: string }[]).find((m) => m.role === "system")?.content ?? "";
  const place = Intl.DateTimeFormat().resolvedOptions().timeZone.split("/").pop()!.replaceAll("_", " ");
  assert.match(system, new RegExp(`Today's date: [A-Z][a-z]+day, \\d{1,2} [A-Z][a-z]+ ${new Date().getFullYear()}\\. The call began at \\d{1,2}:\\d{2} [ap]m, ${place} time\\.$`));
});

test("a greeting talked over while it was still being written keeps what the person heard of it", async () => {
  const trace = await talkedOver(0, { greeting: "Hello, this is the research desk. I can look things up for you. What can I do for you today?" });
  const { ended, keptAs } = turnOf(trace);
  const barged = trace.findIndex((e) => e.type === "meeting:bargeIn" && e.n === 0);
  const lastWritten = trace.findIndex((e) => e.type === "meeting:clause" && e.n === 0 && e.index === 2 && e.step === "written");
  assert.ok(barged >= 0 && (lastWritten < 0 || lastWritten > barged), "the greeting was still being written when the person cut in");
  assert.equal(ended(0)?.outcome, "fastForwarded", "the greeting was kept, with what was heard of it");
  assert.equal(ended(0)?.clausesKept, 1, "one clause had begun to sound");
  const held = ((keptAs(0)?.records as { kind: string; text?: string }[] | undefined) ?? []).map((r) => r.text ?? "").join("");
  assert.match(held, /research desk/, "the conversation holds the clause that sounded");
  assert.doesNotMatch(held, /look things up/, "and not the one the person never heard");
});

/** A voice that takes 0.3 s to make its first sound, then two seconds of it, for whatever it is asked to say. */
const slowVoice: Speech = {
  sampleRate: 24_000,
  speak: () => resource<Subscription<Float32Array, { samples: number }>>(function* (provide) {
    let made = 0;
    yield* provide({
      *next() {
        yield* sleep(made === 0 ? 300 : 0);
        if (made === 2) return { done: true, value: { samples: 2 * 24_000 } };
        made += 1;
        return { done: false, value: new Float32Array(24_000).fill(0.1) };
      },
    });
  }),
};

test("a reply talked over before any of it was due to sound is dropped, its words carried into the next turn, even when it had finished writing", async () => {
  let handOver: ((stream: string, channel: EngineChannel) => void) | undefined;
  const shell: LiveChannels = { onChannel(listener) { handOver = listener; return () => { handOver = undefined; }; } };
  let sounded = 0;
  const view = viewEnd((message) => {
    const sent = message as { type?: string; track?: string; pcm?: Float32Array };
    if (sent.type !== "audio" || sent.track !== "agent") return;
    sounded += sent.pcm?.length ?? 0;
    const played = sounded;
    setTimeout(() => view.say({ type: "played", track: "agent", sample: played }), 5);
  });
  /** The person's voice, on one count of samples across the call: tenths of a second of speech, then of quiet. */
  let at = 0;
  const speak = (after: number, speech: number, quiet: number): void => {
    const pieces = [...Array.from({ length: speech }, () => new Float32Array(1600).fill(1)), ...Array.from({ length: quiet }, () => new Float32Array(1600))];
    pieces.forEach((pcm, i) => { const startSample = at + i * 1600; setTimeout(() => view.say({ type: "audio", track: "user", startSample, pcm }), after + 1 + i); });
    at += pieces.length * 1600;
  };

  const run = await runHarness({
    harness: function* (ctx, events, commands) {
      yield* LiveChannelsCtx.set(shell);
      yield* Services.set({ ...((yield* Services.get()) ?? {}), speech: slowVoice, transcription: listening(), "transcription-turn-detection": sureTurns });
      yield* harness(ctx, events, commands);
    },
    utterances: [
      { kind: "text", text: "Hello, this is the research desk.", inWords: true },
      { kind: "text", text: "Sure, I can look into that.", inWords: true },
      { kind: "text", text: "Of course.", inWords: true },
    ],
    script: [
      { send: { type: "live:open", requestId: "call-1" } },
      {
        on: (ev) => {
          if (ev.type !== "live:opened") return false;
          handOver?.(ev.stream, view.channel);
          view.say({ type: "track", track: "user", participant: "user", sampleRate: 16_000 });
          return true;
        },
      },
      // The greeting is over: the person asks something.
      { on: (ev) => { if (ev.type !== "meeting:participant" || ev.doing !== "listening") return false; speak(0, 9, 8); return true; } },
      // The reply is written at once and asked of the voice; the person goes on talking before any of it sounds.
      { on: (ev) => { if (ev.type !== "meeting:participant" || ev.doing !== "thinking") return false; speak(150, 9, 8); return true; } },
      // What they said becomes the next turn, which is over once the agent listens again.
      { on: (ev) => ev.type === "meeting:participant" && ev.doing === "listening" },
      { on: (ev) => ev.type === "meeting:participant" && ev.doing === "thinking" },
      { on: (ev) => ev.type === "meeting:participant" && ev.doing === "listening" },
    ],
  });

  const trace = run.trace as unknown as Record<string, unknown>[];
  const { started, ended, keptAs } = turnOf(trace);
  const written = (n: number) => trace.find((e) => e.type === "meeting:clause" && e.n === n && e.step === "written");
  const barged = trace.findIndex((e) => e.type === "meeting:bargeIn" && e.n === 1);
  assert.ok(barged >= 0 && trace.indexOf(written(1)!) < barged, "the reply had been written when the person went on talking");
  assert.equal(ended(1)?.clausesKept, 0, "none of it was due to have sounded");
  assert.equal(ended(1)?.outcome, "dropped", "the turn is dropped, not kept as an empty reply");
  assert.equal(keptAs(1), undefined, "nothing of it reached the conversation");
  const pruned = trace.findIndex((e) => e.type === "branch:prune" && e.branchHandle === started(1)?.agentId && e.agentId === undefined);
  assert.ok(pruned >= 0 && pruned < trace.indexOf(started(2)!), "its agent's branch was let go before the next turn");
  assert.match(String(started(2)?.said), new RegExp(String(started(1)?.said).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "what the person said in it was carried into the next turn");
});

/** What a sub-agent finds, and the reply that says it: three clauses, so that it is still being written while its
 *  first is spoken. */
const FINDINGS = "Acme Plumbing and Bolt Plumbing both work in Caroline Springs.";
const SAYS_FINDINGS = "Two plumbers came back. The first is Acme Plumbing. The second is Bolt Plumbing.";

/** A call in which the person asks for something, the agent hands it to a sub-agent, and what the sub-agent found
 *  is said in a turn of its own, which the person talks over: once its first clause has begun to sound, or, `before`,
 *  150 ms after the turn begins, under a voice slow to start, before any of it is due to sound. The turns after it
 *  say `after`. `until` is the steps the run goes on to once the person has talked over the findings. */
async function findingsTalkedOver({ before = false, after, until }: { before?: boolean; after: string; until: (speak: (after: number) => void) => Step[] }): Promise<Record<string, unknown>[]> {
  let handOver: ((stream: string, channel: EngineChannel) => void) | undefined;
  const shell: LiveChannels = { onChannel(listener) { handOver = listener; return () => { handOver = undefined; }; } };
  let sounded = 0;
  const view = viewEnd((message) => {
    const sent = message as { type?: string; track?: string; pcm?: Float32Array };
    if (sent.type !== "audio" || sent.track !== "agent") return;
    sounded += sent.pcm?.length ?? 0;
    const played = sounded;
    setTimeout(() => view.say({ type: "played", track: "agent", sample: played }), 5);
  });
  /** The person's voice, on one count of samples across the call: 0.9 s of speech, then 0.8 s of quiet. */
  let at = 0;
  const speak = (after: number): void => {
    const pieces = [...Array.from({ length: 9 }, () => new Float32Array(1600).fill(1)), ...Array.from({ length: 8 }, () => new Float32Array(1600))];
    pieces.forEach((pcm, i) => { const startSample = at + i * 1600; setTimeout(() => view.say({ type: "audio", track: "user", startSample, pcm }), after + 1 + i); });
    at += pieces.length * 1600;
  };
  let delegated = false;

  const run = await runHarness({
    harness: function* (ctx, events, commands) {
      yield* LiveChannelsCtx.set(shell);
      yield* Services.set({ ...((yield* Services.get()) ?? {}), speech: before ? slowVoice : longVoice, transcription: listening(), "transcription-turn-detection": sureTurns });
      yield* harness(ctx, events, commands);
    },
    utterances: [
      { kind: "text", text: "Hello, this is the research desk.", inWords: true },
      { kind: "tool", text: "", tool: { name: "create_task", args: { tasks: [{ task: "Find plumbers in Caroline Springs", source: "web_research" }] } } },
      { kind: "report", text: FINDINGS },
      { kind: "text", text: SAYS_FINDINGS, inWords: true },
      ...Array.from({ length: 4 }, () => ({ kind: "text" as const, text: after, inWords: true })),
    ],
    script: [
      { send: { type: "live:open", requestId: "call-1" } },
      {
        on: (ev) => {
          if (ev.type !== "live:opened") return false;
          handOver?.(ev.stream, view.channel);
          view.say({ type: "track", track: "user", participant: "user", sampleRate: 16_000 });
          return true;
        },
      },
      // The greeting is over: the person asks for something, and the agent hands it on.
      { on: (ev) => { if (ev.type !== "meeting:participant" || ev.doing !== "listening") return false; speak(0); return true; } },
      { on: (ev) => { if (ev.type !== "meeting:task" || ev.state !== "done") return false; delegated = true; return true; } },
      // What it found is being said: the person talks over it.
      before
        ? { on: (ev) => { if (ev.type !== "meeting:participant" || ev.doing !== "thinking") return false; speak(150); return true; } }
        : { on: (ev) => { if (ev.type !== "meeting:participant" || ev.doing !== "speaking") return false; speak(0); return true; } },
      ...until(speak),
    ],
  });
  assert.ok(delegated, "the task was handed on, and came back");
  return run.trace as unknown as Record<string, unknown>[];
}

/** Each turn that said what a sub-agent found, in order. */
const findingsTurns = (trace: Record<string, unknown>[]) => trace.filter((e) => e.type === "meeting:turnStarted" && e.from === "work").map((e) => e.n as number);

test("what a sub-agent found, talked over once it had begun to sound, keeps what the person heard and is not said again", async () => {
  const trace = await findingsTalkedOver({
    after: "Of course.",
    // The person's words are answered; later they say something more, and that is answered too.
    until: (speak) => [
      { on: (ev) => ev.type === "meeting:participant" && ev.doing === "thinking" },
      { on: (ev) => { if (ev.type !== "meeting:participant" || ev.doing !== "listening") return false; speak(300); return true; } },
      { on: (ev) => ev.type === "meeting:participant" && ev.doing === "thinking" },
      { on: (ev) => ev.type === "meeting:participant" && ev.doing === "listening" },
    ],
  });
  const { ended, keptAs } = turnOf(trace);
  const [n, ...again] = findingsTurns(trace);
  assert.ok(n !== undefined, "what was found was said in a turn of its own");
  const barged = trace.findIndex((e) => e.type === "meeting:bargeIn" && e.n === n);
  const lastWritten = trace.findIndex((e) => e.type === "meeting:clause" && e.n === n && e.index === 2 && e.step === "written");
  assert.ok(barged >= 0 && (lastWritten < 0 || lastWritten > barged), "it was still being written when the person cut in");
  assert.equal(ended(n)?.outcome, "fastForwarded", "it was kept, with what was heard of it");
  assert.equal(ended(n)?.clausesKept, 1, "one clause had begun to sound");
  const said = ((keptAs(n)?.records as { kind: string; text?: string }[] | undefined) ?? []).filter((r) => r.kind === "assistant").map((r) => r.text ?? "").join("");
  assert.match(said, /Two plumbers came back/, "the conversation holds the clause that sounded");
  assert.doesNotMatch(said, /Bolt/, "and not the ones the person never heard");
  assert.match(String(keptAs(n)?.prompt), /Bolt Plumbing both work/, "and the whole of what was found, which the agent can go on from");
  assert.deepEqual(again, [], "what was found was not said again");
});

test("what a sub-agent found, talked over before any of it was due to sound, is said again", async () => {
  const trace = await findingsTalkedOver({
    before: true,
    after: SAYS_FINDINGS,
    // What was found is said again, and the person's words are answered: each kept whole.
    until: () => [
      { on: (ev) => ev.type === "meeting:turn" && ev.ended === "kept" },
      { on: (ev) => ev.type === "meeting:turn" && ev.ended === "kept" },
    ],
  });
  const { started, ended } = turnOf(trace);
  const turns = findingsTurns(trace);
  const [first] = turns;
  const last = turns[turns.length - 1]!;
  assert.equal(ended(first!)?.outcome, "dropped", "the turn nobody heard begin was dropped");
  assert.equal(ended(first!)?.clausesKept, 0);
  assert.ok(last !== first, "what was found was said again");
  assert.equal(ended(last)?.outcome, "fastForwarded", "and kept");
  assert.equal(started(last)?.said, started(first!)?.said, "the same findings");
});
