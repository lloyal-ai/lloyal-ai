/**
 * what a sub-agent of a call is told when it is started. A file the reader shared in
 * the chat reaches it through its own prompt, as each source lists what it reads: a document is then named to its
 * tools by the title it is listed under. It is given the skill of the source its task is for, as a research task is,
 * and its task carries what the reader said, in their own words.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Ability } from "@lloyal-labs/rig";
import type { Attachment } from "@lloyal-labs/media";
import { owesEnding, taskContent, taskPrompt, taskSeats } from "../../src/harness/meeting.js";

const paper = { digest: "sha256:" + "a".repeat(64), mediaType: "application/vnd.oci.image.manifest.v1+json", size: 1 } as Attachment;

/** A source that reads documents, as the documents ability lists them: one line per root it is given. */
const documents = {
  manifest: { name: "documents", protocol: { name: "document_research", tools: ["search_documents", "read_document"], useWhen: "reading the documents attached" } },
  source: { promptData: (roots: readonly Attachment[] = []) => ({ toc: roots.map(() => "Fixture Paper — 1 page").join("\n") }) },
  skill: "Read before you quote.",
} as unknown as Ability;

/** A source of the open web, with a skill of its own. */
const web = {
  manifest: { name: "web", protocol: { name: "web_research", tools: ["web_search", "fetch_page"], useWhen: "the open web" } },
  source: { promptData: () => ({ toc: "" }) },
  skill: "Fetch the pages a search points to.",
} as unknown as Ability;

test("a sub-agent started after a file was shared is told the file, as the source that reads it lists it", () => {
  const prompt = taskPrompt([documents], [paper], "report");
  assert.match(prompt, /# document_research — available files\nFixture Paper — 1 page/);
});

test("with nothing shared, a sub-agent is told no files", () => {
  assert.doesNotMatch(taskPrompt([documents], [], "report"), /available files/);
});

test("a sub-agent is given the skill of the source its task is for, and no other source's", () => {
  const prompt = taskPrompt([web, documents], [], "report", documents);
  assert.match(prompt, /Apply the \*\*document_research\*\* protocol\.\n\nRead before you quote\./);
  assert.doesNotMatch(prompt, /Fetch the pages a search points to/);
});

test("a task carries what the reader said, in their own words, and stands alone when they said nothing", () => {
  const content = taskContent("List MedGemma 2's features", "list the actual features, don't summarize");
  assert.match(content, /^List MedGemma 2's features/);
  assert.match(content, /list the actual features, don't summarize/);
  assert.equal(taskContent("List MedGemma 2's features", ""), "List MedGemma 2's features");
});

test("a task follows whichever agent is seated on it: a heal's replacement, seated under the same key, takes it over", () => {
  const seats = taskSeats();
  const key = seats.open(1);
  assert.equal(seats.taskOf(7), undefined, "no agent is on a task before one is seated");
  seats.seat(key, 7);
  assert.deepEqual([seats.taskOf(7), seats.agentOn(1)], [1, 7]);
  seats.seat(key, 9);
  assert.deepEqual([seats.taskOf(9), seats.agentOn(1)], [1, 9], "the replacement is on the task");
  assert.equal(seats.taskOf(7), undefined, "the agent it replaced is on none");
  seats.seat("turn-3", 4);
  seats.seat(undefined, 5);
  assert.deepEqual([seats.taskOf(4), seats.taskOf(5)], [undefined, undefined], "an agent spawned under no task's key sits on none");
});

test("the ending is owed after a turn kept with a cut reply, cleared by a turn kept whole, and kept through a turn not kept", () => {
  const cases: [owed: boolean, turn: { kept: boolean; cut: boolean }, after: boolean][] = [
    [false, { kept: true, cut: true }, true],
    [true, { kept: true, cut: true }, true],
    [true, { kept: true, cut: false }, false],
    [false, { kept: true, cut: false }, false],
    [true, { kept: false, cut: false }, true],
    [false, { kept: false, cut: false }, false],
  ];
  for (const [owed, turn, after] of cases) assert.equal(owesEnding(owed, turn), after, JSON.stringify({ owed, turn }));
});
