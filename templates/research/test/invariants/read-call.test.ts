/**
 * Reading a call from its trace: the script picks the call and the turn it is asked for, and a turn's prompt is the
 * one that call held, never an earlier brief's or call's.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const STREAM = "live://0f3a9c1e";

/** A session in which a brief ran before the call: two spine headers, the brief's first. */
function trace(): string {
  const events = [
    { traceId: 1, parentTraceId: null, ts: 0, type: "trace:clock", timeOrigin: 0 },
    { traceId: 2, parentTraceId: null, ts: 5, type: "prompt:format", role: "spine", promptText: "THE BRIEF'S HEADER" },
    { traceId: 3, parentTraceId: null, ts: 10, type: "scope:open", name: "live:stream", meta: { stream: STREAM } },
    { traceId: 4, parentTraceId: 3, ts: 11, type: "prompt:format", role: "spine", promptText: "THE CALL'S HEADER" },
    { traceId: 5, parentTraceId: 3, ts: 12, type: "meeting:turnStarted", stream: STREAM, n: 0, agentId: 7, from: "greeting", said: "pick up", heard: [] },
    { traceId: 6, parentTraceId: 3, ts: 20, type: "scope:close" },
  ];
  const path = join(mkdtempSync(join(tmpdir(), "read-call-")), "trace-call.jsonl");
  writeFileSync(path, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return path;
}

const read = (...args: string[]) =>
  spawnSync(process.execPath, ["--import", "tsx", "scripts/read-call.ts", ...args], { cwd: ROOT, encoding: "utf8" });

test("a call is chosen by the stream it was asked for", () => {
  const ran = read(trace(), "--call", "0f3a9c1e");
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, new RegExp(`Call ${STREAM}`));
});

test("a turn's prompt starts from the header its own call held, not an earlier one in the session", () => {
  const ran = read(trace(), "--call", "0f3a9c1e", "--turn", "0");
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /THE CALL'S HEADER/);
  assert.doesNotMatch(ran.stdout, /THE BRIEF'S HEADER/);
});

test("a turn's prompt shows the ending the turn after a cut wrote, where it wrote it: ahead of that turn's prompt", () => {
  const cut = { traceId: 7, parentTraceId: 3, ts: 13, type: "spine:fastForward", agentId: 7, positionBefore: 10, positionAfter: 20, prompt: "<|im_start|>user\nFIRST<|im_end|>\n<|im_start|>assistant\n", enableThinking: false, records: [{ kind: "assistant", text: "the words kept" }] };
  const next = { traceId: 8, parentTraceId: 3, ts: 15, type: "spine:fastForward", agentId: 8, positionBefore: 20, positionAfter: 30, prompt: "<|im_start|>user\nSECOND<|im_end|>\n<|im_start|>assistant\n", ending: "…", enableThinking: false, records: [{ kind: "assistant", text: "the reply" }] };
  const asked = { traceId: 9, parentTraceId: 3, ts: 16, type: "meeting:turnStarted", stream: STREAM, n: 2, agentId: 9, from: "reader", said: "and then", heard: [] };
  const path = join(mkdtempSync(join(tmpdir(), "read-call-")), "trace-ended.jsonl");
  const events = readFileSync(trace(), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { ts: number });
  writeFileSync(path, [...events.filter((e) => e.ts < 20), cut, next, asked, ...events.filter((e) => e.ts >= 20)].map((e) => JSON.stringify(e)).join("\n") + "\n");
  const ran = read(path, "--call", "0f3a9c1e", "--turn", "2");
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /the words kept\n…<\|im_start\|>user\nSECOND/);
});
