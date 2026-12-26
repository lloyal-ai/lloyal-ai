import { test } from "node:test";
import assert from "node:assert/strict";
import { OcrCache } from "../../src/harness/ocr-cache.js";

const reading = (text: string) => ({ text, lines: [{ text, score: 0.9 }] });

test("bounds pending OCR work and resolves discarded waiters", async () => {
  const cache = new OcrCache();
  const first = cache.reserve("one")!;
  const second = cache.reserve("two")!;
  const third = cache.reserve("three")!;
  assert.equal(first.discarded, true, "the oldest pending job is discarded when the bound is exceeded");
  assert.equal(await first.entry.promise, null);
  assert.equal(first.entry.error, "superseded");
  assert.equal(cache.get("one"), undefined);

  const fourth = cache.reserve("four")!;
  assert.equal(second.discarded, true);
  cache.prioritize("four");
  assert.equal(third.discarded, true);
  assert.equal(await third.entry.promise, null);
  assert.equal(await second.entry.promise, null);

  const fourReading = reading("four");
  cache.complete(fourth, fourReading);
  assert.equal(await fourth.entry.promise, fourReading);
  assert.equal(cache.get("four")?.reading?.text, "four");
});

test("clears pending waiters and settled entries when a call ends", async () => {
  let cleared = 0;
  const cache = new OcrCache(() => { cleared += 1; });
  const done = cache.reserve("done")!;
  cache.complete(done, reading("done"));
  const pending = cache.reserve("pending")!;
  cache.clear();
  assert.equal(pending.discarded, true);
  assert.equal(await pending.entry.promise, null);
  assert.equal(pending.entry.error, "call ended");
  assert.equal(cache.get("done"), undefined);
  assert.equal(cache.get("pending"), undefined);
  assert.equal(cleared, 1, "the pending-payload owner is told to clear with the cache");
});

test("protects the current turn's prioritized job from newer frames", async () => {
  const cache = new OcrCache();
  const first = cache.reserve("first")!;
  const second = cache.reserve("second")!;
  cache.prioritize("first");
  assert.equal(second.discarded, true);
  const third = cache.reserve("third")!;
  const fourth = cache.reserve("fourth")!;
  assert.equal(first.discarded, false, "the prioritized job stays pending");
  assert.equal(third.discarded, true, "the oldest unpinned job is evicted instead");
  const firstReading = reading("first");
  cache.complete(first, firstReading);
  assert.equal(await first.entry.promise, firstReading);
  void fourth;
});

test("tells the worker when a job is discarded so an active read can be cancelled", async () => {
  const discarded: string[] = [];
  const cache = new OcrCache(() => {}, (job) => { discarded.push(job.digest); });
  const first = cache.reserve("first")!;
  const second = cache.reserve("second")!;
  cache.prioritize("first");
  assert.deepEqual(discarded, ["second"]);
  cache.clear();
  assert.deepEqual(discarded, ["second", "first"]);
  assert.equal(first.discarded, true);
  assert.equal(second.discarded, true);
});

test("evicts oldest settled entries beyond the cache bound", async () => {
  const cache = new OcrCache();
  for (let i = 0; i < 40; i += 1) {
    const job = cache.reserve(`d${i}`)!;
    cache.complete(job, reading(`text ${i}`));
  }
  assert.equal(cache.get("d0"), undefined);
  assert.equal(cache.get("d39")?.reading?.text, "text 39");
});
