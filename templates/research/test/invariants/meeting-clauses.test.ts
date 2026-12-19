/**
 * where a reply is cut into the clauses it is spoken in. Asked as the meeting
 * asks it, a token at a time: of the reply so far, with what is being written now at its end.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { clauseOf, heldClause } from "../../src/harness/meeting.js";

/** The clauses a reply is cut into when it is written a word at a time. */
function clauses(reply: string): string[] {
  const out: string[] = [];
  let pending = "";
  for (const word of reply.split(" ")) {
    const next = pending ? `${pending} ${word}` : word;
    if (pending && clauseOf(next, out.length === 0)) { out.push(pending); pending = word; } else pending = next;
  }
  return [...out, pending];
}

test("a sentence is a clause, however short", () => {
  assert.deepEqual(clauses("Hello! How can I help you today?"), ["Hello!", "How can I help you today?"]);
});

test("a reply's first words are cut at a comma once four of them are written, so its first sound comes early", () => {
  assert.deepEqual(clauses("I've sent a request for that, and it should be back soon."), ["I've sent a request for that,", "and it should be back soon."]);
  // One word and a comma is not worth a clause of its own; the next comma that has four words behind it is.
  assert.deepEqual(clauses("Sure, I can look that up, give me a moment."), ["Sure, I can look that up,", "give me a moment."]);
});

test("a later clause is cut at a comma once it has run a dozen words, so no clause is too long to start sounding in time", () => {
  const long = "Given the partly sunny and pleasant weather in Bright on Tuesday, the first of December, with temperatures around twenty degrees and a low of nine, suitable activities include outdoor sightseeing, picnics, light hiking, outdoor photography, visiting local attractions, casual outdoor dining, bird watching and outdoor yoga.";
  const cut = clauses(`Here it is. ${long}`).slice(1);
  assert.ok(cut.length >= 3, `the long sentence is spoken in several clauses, not one: ${JSON.stringify(cut)}`);
  assert.equal(cut.join(" "), long);
  // Every cut inside it is at a comma with at least a dozen words behind it.
  for (const clause of cut.slice(0, -1)) {
    assert.match(clause, /,$/);
    assert.ok(clause.split(" ").length >= 12, `a clause cut short: ${clause}`);
  }
});

test("a short list is not chopped at each of its commas", () => {
  assert.deepEqual(clauses("Okay. It could be picnics, hiking, or bird watching."), ["Okay.", "It could be picnics, hiking, or bird watching."]);
});

/** The clauses the meeting speaks when a reply is sampled a token at a time: a stretch ends when the reply so far
 *  holds a whole clause, and that clause is what is spoken; what the reply holds past it, and the token that showed
 *  the clause had ended, begin the next. */
function spokenFrom(tokens: string[]): string[] {
  const out: string[] = [];
  let pending = "";
  for (const token of tokens) {
    const after = pending + token;
    const clause = pending ? heldClause(pending, after, out.length === 0) : null;
    if (clause !== null) { out.push(clause.trim()); pending = pending.slice(clause.length) + token; } else pending = after;
  }
  return [...out, pending.trim()];
}

test("a clause is spoken whole when the token that ends it also carries what follows: its stop is never left to the next", () => {
  // One token can hold a sentence's stop and the break after it; the clause is not spoken until it holds the stop.
  assert.deepEqual(spokenFrom(["Hello", ".\n\n", "How", " are", " you", "?"]), ["Hello.", "How are you?"]);
  assert.deepEqual(spokenFrom(["I've", " sent", " a", " request", ", ", "and", " it", " is", " on", " its", " way", "."]), ["I've sent a request,", "and it is on its way."]);
  // Tokens that keep the stop and the break apart are cut as before.
  assert.deepEqual(spokenFrom(["Hello", ".", "\n\n", "How", " are", " you", "?"]), ["Hello.", "How are you?"]);
  // One that carries the stop and the start of the next word: the word is spoken whole, in the clause it begins.
  assert.deepEqual(spokenFrom(["Hello", ". H", "ow", " are", " you", "?"]), ["Hello.", "How are you?"]);
});
