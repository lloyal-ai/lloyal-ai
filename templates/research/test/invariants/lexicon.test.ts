import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "effection";
import { openLexicon, replace } from "../../src/user/lexicon.js";
import { lexiconCommands } from "../../src/voice/commands.js";
import type { SettingsStore, UserSettings } from "../../src/user/store.js";
import type { LexiconEntry } from "../../src/protocol.js";

const words: LexiconEntry[] = [
  { term: "lloyal", heardAs: ["loyal", "l oil"] },
  { term: "Kazim", heardAs: ["kazem"] },
];

test("a heard spelling is replaced by the term, and only as a whole word", () => {
  assert.equal(replace(words, "a loyal friend").text, "a lloyal friend");
  assert.equal(replace(words, "a loyalty scheme").text, "a loyalty scheme");
});

test("the term's own spelling is what lands, whatever the heard spelling's case", () => {
  assert.equal(replace(words, "Loyal friends").text, "lloyal friends");
  assert.equal(replace(words, "kazem said so").text, "Kazim said so");
});

test("a phrase of two words is replaced as one", () => {
  assert.equal(replace(words, "an l oil moment").text, "an lloyal moment");
});

test("a term with no heard spellings changes nothing", () => {
  assert.equal(replace([{ term: "Parrot" }], "a parrot").text, "a parrot");
});

test("the count says how many places changed", () => {
  assert.equal(replace(words, "loyal and loyal").replaced, 2);
  assert.equal(replace(words, "nothing here").replaced, 0);
});

/** A store that keeps the document in memory: what the file store does, without a file. */
const memory = (): SettingsStore & { current(): UserSettings } => {
  let settings: UserSettings = { version: 1, transcription: { entries: [] } };
  return {
    *read() { return settings; },
    *set(next) { settings = next; },
    current: () => settings,
  };
};

test("adding a word keeps its place and merges the spellings it was heard as", async () => {
  const store = memory();
  await run(function* () {
    const words = yield* openLexicon(store);
    yield* words.add("lloyal", ["loyal"]);
    yield* words.add("lloyal", ["l oil", "loyal"]);
    yield* words.add("Kazim");
    assert.deepEqual(words.entries(), [
      { term: "lloyal", heardAs: ["loyal", "l oil"] },
      { term: "Kazim" },
    ]);
  });
  assert.deepEqual(store.current().transcription.entries, [
    { term: "lloyal", heardAs: ["loyal", "l oil"] },
    { term: "Kazim" },
  ]);
});

test("removing a word forgets it, whatever its case", async () => {
  const store = memory();
  await run(function* () {
    const words = yield* openLexicon(store);
    yield* words.add("lloyal");
    yield* words.remove("LLOYAL");
    assert.deepEqual(words.entries(), []);
  });
});

test("an empty term is refused, so a stray Enter adds nothing", async () => {
  const store = memory();
  await run(function* () {
    const words = yield* openLexicon(store);
    yield* words.add("   ");
    assert.deepEqual(words.entries(), []);
  });
});

test("replacements run in one pass, so one rule cannot feed another", () => {
  const entries: LexiconEntry[] = [
    { term: "Loyal Labs", heardAs: ["loyal"] },
    { term: "Labs Inc", heardAs: ["labs"] },
  ];
  assert.deepEqual(replace(entries, "loyal labs"), { text: "Loyal Labs Labs Inc", replaced: 2 });
});

test("a case-only spelling is replaced with the term, and an already-correct spelling is not counted", () => {
  assert.deepEqual(replace([{ term: "GitHub", heardAs: ["github"] }], "github"), { text: "GitHub", replaced: 1 });
  assert.deepEqual(replace([{ term: "foo", heardAs: ["FOO"] }], "foo"), { text: "foo", replaced: 0 });
  assert.deepEqual(replace([{ term: "foo", heardAs: ["FOO"] }], "FOO"), { text: "foo", replaced: 1 });
});

test("unicode case matching picks the matched spelling, not lowercased text", () => {
  assert.deepEqual(replace([{ term: "Sigma", heardAs: ["σ"] }], "ς"), { text: "Sigma", replaced: 1 });
  assert.deepEqual(replace([{ term: "Istanbul", heardAs: ["İstanbul"] }], "İstanbul"), { text: "Istanbul", replaced: 1 });
});

test("a failed save leaves the lexicon as it was", async () => {
  let settings: UserSettings = { version: 1, transcription: { entries: [] } };
  const store: SettingsStore = {
    *read() { return settings; },
    *set() { throw new Error("disk full"); },
  };
  await run(function* () {
    const words = yield* openLexicon(store);
    let failed = false;
    try { yield* words.add("lloyal", ["loyal"]); } catch { failed = true; }
    assert.equal(failed, true);
    assert.deepEqual(words.entries(), []);
  });
  assert.deepEqual(settings.transcription.entries, []);
});

test("lexicon commands ignore malformed payloads and publish only on success", async () => {
  const entries: LexiconEntry[] = [];
  const sent: unknown[] = [];
  const lexicon = {
    entries: () => entries,
    terms: () => [],
    *add(term: string, heardAs?: readonly string[]) {
      entries.push({ term, ...(heardAs && heardAs.length ? { heardAs: [...heardAs] } : {}) });
    },
    *remove(term: string) { const at = entries.findIndex((e) => e.term === term); if (at >= 0) entries.splice(at, 1); },
  };
  const group = lexiconCommands({ wire: { *send(event) { sent.push(event); } }, lexicon });
  await run(function* () {
    yield* group.handlers.add_lexicon_term!({ type: "add_lexicon_term", term: 42 as unknown as string });
    yield* group.handlers.add_lexicon_term!({ type: "add_lexicon_term", term: "x", heardAs: [1 as unknown as string] });
    assert.equal(sent.length, 0);
    yield* group.handlers.add_lexicon_term!({ type: "add_lexicon_term", term: "lloyal", heardAs: ["loyal"] });
    yield* group.handlers.remove_lexicon_term!({ type: "remove_lexicon_term", term: "lloyal" });
  });
  assert.equal(sent.length, 2);
  assert.deepEqual(entries, []);

  const failing = lexiconCommands({
    wire: { *send(event) { sent.push(event); } },
    lexicon: { ...lexicon, *add() { throw new Error("disk full"); } },
  });
  await run(function* () {
    yield* failing.handlers.add_lexicon_term!({ type: "add_lexicon_term", term: "x" });
  });
  assert.deepEqual(sent.at(-1), { type: "ui:error", message: "Your words could not be saved; the file was left as it was." });
});

test("adding a term matches an existing term even if the store returned it untrimmed", async () => {
  const settings: UserSettings = { version: 1, transcription: { entries: [{ term: " lloyal ", heardAs: ["loyal"] }] } };
  const store: SettingsStore = { *read() { return settings; }, *set(next) { Object.assign(settings, next); } };
  await run(function* () {
    const words = yield* openLexicon(store);
    yield* words.add("lloyal", ["loyal"]);
    assert.deepEqual(words.entries(), [{ term: " lloyal ", heardAs: ["loyal"] }]);
  });
});
