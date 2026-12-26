#!/usr/bin/env node
import fs from 'node:fs';
const file = process.argv[2];
if (!file) { console.error('usage: node scripts/analyze-visual.mjs <trace.jsonl>'); process.exit(1); }
const events = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
const visuals = events.filter((e) => e.type === 'meeting:visual');
const turns = events.filter((e) => e.type === 'meeting:turnStarted');
const seen = new Map();
const perTurn = new Map();
for (const v of visuals) {
  if (v.outcome === 'admitted') {
    const identity = JSON.stringify(v.observations.map((o) => [o.source, o.track, o.timeMs, o.timesMs, o.rootDigests, o.detailDigest]));
    seen.set(identity, (seen.get(identity) ?? 0) + 1);
  }
  perTurn.set(v.n, { ...(perTurn.get(v.n) ?? {}), ts: v.ts, outcome: v.outcome, alreadyLive: v.alreadyLive ?? false, moved: v.moved ?? 0, observations: v.observations.length });
}
let firstTokenLatency = [];
for (const t of turns) {
  const first = events.find((e) => e.type === 'agent:token' && e.agentId === t.agentId && e.ts >= t.ts);
  if (first) firstTokenLatency.push(Number(first.ts) - Number(t.ts));
}
const duplicateIdentities = [...seen.entries()].filter(([, n]) => n > 1);
const avg = (a) => a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null;
console.log(JSON.stringify({
  file,
  visuals: visuals.length,
  admitted: visuals.filter((v) => v.outcome === 'admitted').length,
  alreadyLive: visuals.filter((v) => v.alreadyLive).length,
  movedCells: visuals.reduce((n, v) => n + (v.moved ?? 0), 0),
  duplicateObservationGroups: duplicateIdentities.length,
  duplicateObservationAdmissions: duplicateIdentities.reduce((n, [, c]) => n + c, 0),
  turns: turns.length,
  avgFirstTokenLatencyMs: avg(firstTokenLatency),
  firstTokenLatencySamples: firstTokenLatency.length,
}, null, 2));
