/**
 * which tone a change in who is on a call asks for. The tones themselves are
 * sound, and the ear is their test; what is held here is the rule that picks one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { joinedOrLeft } from "../../src/ui/call-tones.js";

test("someone new on the call is a join, and someone gone from it is a leave", () => {
  assert.equal(joinedOrLeft([], [1]), "joined");
  assert.equal(joinedOrLeft([1], [1, 2]), "joined");
  assert.equal(joinedOrLeft([1, 2], [2]), "left");
  assert.equal(joinedOrLeft([2], []), "left");
});

test("the same people on the call is no tone, in whatever order they are listed", () => {
  assert.equal(joinedOrLeft([], []), null);
  assert.equal(joinedOrLeft([1, 2], [2, 1]), null);
});

test("one leaving as another joins is heard as the join", () => {
  assert.equal(joinedOrLeft([1], [2]), "joined");
});

test("a call that begins or ends is neither: who was on it then did not join or leave it", () => {
  assert.equal(joinedOrLeft(null, [1]), null);
  assert.equal(joinedOrLeft([1], null), null);
  assert.equal(joinedOrLeft(null, null), null);
});
