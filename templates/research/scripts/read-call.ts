/**
 * Read a call from its session trace alone: the calls in the file, one call's timeline, each turn's summary, a
 * turn's whole prompt, and each retained track written out as a WAV beside the trace.
 *
 *   npx tsx scripts/read-call.ts [trace.jsonl] [--call <stream>] [--turn <n>] [--store <media dir>]
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { FileAttachmentStore } from "@lloyal-labs/media/node";
import { resolveAudio } from "@lloyal-labs/media";

type Event = {
  traceId: number; parentTraceId: number | null; ts: number; type: string;
  stream?: string; name?: string; meta?: { stream?: string };
  [key: string]: unknown;
};

const { values: { call: chosenCall, turn: chosenTurn, store: storeDir }, positionals: [given] } = parseArgs({
  allowPositionals: true,
  options: { call: { type: "string" }, turn: { type: "string" }, store: { type: "string", default: "media" } },
});
const tracePath = given ?? latestTrace();
if (!tracePath) { console.error("No trace file found under reports/."); process.exit(1); }

function latestTrace(): string | undefined {
  let dir = "reports";
  try {
    const files = readdirSync(dir).filter((f) => /^trace-.*\.jsonl$/.test(f));
    if (files.length === 0) return undefined;
    return join(dir, files.sort((a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs)[0]!);
  } catch { return undefined; }
}

const events = readFileSync(tracePath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Event);
const clock = events.find((e) => e.type === "trace:clock");
const origin = (clock?.timeOrigin as number | undefined) ?? 0;
const wall = (e: Event): string => new Date(origin + e.ts).toISOString().slice(11, 23);
const scopes = events.filter((e) => e.type === "scope:open" && e.name === "live:stream" && e.meta?.stream);
const scopeOf = (e: Event) => scopes.find((s) => s.meta!.stream === e.stream);
const calls = scopes.map((s) => {
  const stream = s.meta!.stream!;
  const end = events.find((e) => e.type === "scope:close" && e.parentTraceId === s.traceId);
  const count = events.filter((e) => e.parentTraceId === s.traceId || e.stream === stream).length;
  return { stream, start: s.ts, end: end?.ts ?? Infinity, open: s, count };
});

if (!chosenCall) {
  console.log(`${tracePath}: ${calls.length} call(s)`);
  for (const c of calls) console.log(`  ${c.stream}  ${wall(c.open)}  ${Number.isFinite(c.end) ? `${Math.round((c.end - c.start) / 1000)}s` : 'open'}  ${c.count} events`);
  process.exit(0);
}

const call = calls.find((c) => c.stream === chosenCall || c.stream.endsWith(chosenCall));
if (!call) { console.error(`No call ${chosenCall} in ${tracePath}.`); process.exit(1); }
const inCall = events.filter((e) =>
  e.parentTraceId === call.open.traceId || e.stream === call.stream ||
  (e.type.startsWith("meeting:") && e.ts >= call.start && e.ts <= call.end) ||
  (e.type.startsWith("pool:") || e.type.startsWith("agent:") || e.type.startsWith("branch:") || e.type.startsWith("spine:") || e.type.startsWith("prompt:") || e.type.startsWith("tool:") || e.type === "scope:open" || e.type === "scope:close") && e.ts >= call.start && e.ts <= call.end);

const writer = (e: Event): string =>
  e.type.startsWith("meeting:") ? "meeting" :
  e.type.startsWith("stream:") || e.type.startsWith("scope:") && e.name === "live:stream" ? "stream" :
  e.type.startsWith("pool:") || e.type.startsWith("agent:") || e.type.startsWith("branch:") || e.type.startsWith("spine:") || e.type.startsWith("prompt:") || e.type.startsWith("tool:") ? "pool" : "other";
const at = (e: Event): string => `${wall(e)} +${String(Math.round(e.ts - call.start)).padStart(6)}ms ${writer(e).padEnd(7)} ${e.type}${e.type === "stream:received" || e.type === "stream:sent" ? ` ${JSON.stringify((e.message as { type?: string })?.type ?? e.message)}` : ""}`;

if (!chosenTurn) {
  console.log(`Call ${call.stream}: ${wall(call.open)} (${Math.round((call.end - call.start) / 1000)}s)`);
  for (const e of inCall) console.log(at(e));
  console.log("\nTurns:");
  for (const started of events.filter((e) => e.type === "meeting:turnStarted" && e.stream === call.stream)) {
    const n = started.n as number, agentId = started.agentId as number;
    const ended = events.find((e) => e.type === "meeting:turnEnded" && e.stream === call.stream && e.n === n);
    const clauses = events.filter((e) => e.type === "meeting:clause" && e.stream === call.stream && e.n === n);
    const stop = events.filter((e) => e.type === "agent:token" && e.agentId === agentId && e.stop === true).at(-1);
    const barge = events.find((e) => e.type === "meeting:bargeIn" && e.stream === call.stream && e.n === n);
    console.log(`  turn ${n} agent ${agentId} (${started.from}) ${JSON.stringify(String(started.said).slice(0, 80))}`);
    console.log(`    clauses: ${clauses.filter((c) => c.step === "written").map((c) => JSON.stringify(c.text)).join(" | ")}`);
    console.log(`    outcome: ${ended?.outcome ?? "?"}${ended?.why ? ` (${ended.why})` : ""} barged=${ended?.barged ?? false}${barge ? ` hearing=${barge.hearing}` : ""} clausesKept=${ended?.clausesKept ?? 0}`);
    console.log(`    stop=${stop ? JSON.stringify({ token: stop.token, text: stop.text }) : "none"} tokens=${events.filter((e) => e.type === "agent:token" && e.agentId === agentId).length}`);
  }
  // Retained tracks: write each WAV beside the trace.
  const closed = events.find((e) => e.type === "stream:closed" && e.stream === call.stream);
  const retained = (closed?.retained as { track: string; participant: string; root: unknown }[] | undefined) ?? [];
  if (retained.length > 0) {
    const store = new FileAttachmentStore(storeDir);
    for (const track of retained) {
      try {
        const audio = resolveAudio(store, track.root as never, { maxDurationSeconds: 4 * 60 * 60, maxBytes: 4 * 60 * 60 * 48000 * 2 + 44, maxSampleRate: 48000 });
        const out = join(dirname(tracePath), `${basename(tracePath, ".jsonl")}-${call.stream.slice("live://".length)}-${track.track}.wav`);
        writeFileSync(out, audio.bytes);
        console.log(`  wrote ${out}`);
      } catch (error) {
        console.error(`  could not write ${track.track}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  process.exit(0);
}

// One turn's whole prompt as the call held it.
const started = events.find((e) => e.type === "meeting:turnStarted" && e.stream === call.stream && e.n === Number(chosenTurn));
if (!started) { console.error(`No turn ${chosenTurn} in ${call.stream}.`); process.exit(1); }
// The call's own spine header: the last one written in the call before this turn, never an earlier brief's or call's.
const header = events.filter((e) => e.type === "prompt:format" && e.role === "spine" && e.ts >= call.start && e.ts <= started.ts).at(-1);
const spine = events.filter((e) => e.type === "spine:fastForward" && e.ts <= started.ts && e.ts >= call.start);
console.log(header ? String(header.promptText) : "(no spine header recorded)");
for (const turn of spine) {
  // The ending this turn's suffix wrote closes the turn before it, ahead of this turn's prompt.
  if (turn.ending) process.stdout.write(String(turn.ending));
  console.log(String(turn.prompt));
  for (const record of (turn.records as { kind: string; text?: string; resultStr?: string; callId?: string }[] | undefined) ?? []) {
    if (record.kind === "assistant" || record.kind === "probe") process.stdout.write(record.text ?? "");
    else if (record.kind === "toolResult") process.stdout.write(`\n[tool ${record.callId}] ${record.resultStr ?? ""}\n`);
    else if (record.kind === "nudge") process.stdout.write(`\n[nudge] ${record.resultStr ?? ""}\n`);
  }
  console.log("");
}
console.log(`--- turn ${chosenTurn} (${started.from}) ---\n${String(started.said)}`);
