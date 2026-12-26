/**
 * what a meeting client derives from a call before it draws it. Captions are lines
 * by speaker, as its chat shows them, and a gallery is as square as it can be.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { attachmentId, resolvePrefix } from "@lloyal-labs/media";
import type { Attachment } from "@lloyal-labs/media";
import { announcement, byFirstSeen, callKey, captionLines, galleryOf, latchVideoFailure, liveCameraTrack, orbLevel, planVideo, sharedDigests, type CallHeard, type CaptionLine } from "../../src/ui/parts/meeting-client.js";

const said = (id: string, participant: string, text: string, final = true): CaptionLine => ({ id, participant, text, final });

test("what one participant says before another speaks is one line, however many pieces it was captioned in", () => {
  const lines = captionLines([
    said("1", "agent", "I'll look that up."),
    said("2", "agent", "Give me a moment."),
    said("3", "user", "Thanks"),
    said("4", "agent", "Here it is."),
  ]);
  assert.deepEqual(lines.map((line) => [line.participant, line.text]), [
    ["agent", "I'll look that up. Give me a moment."],
    ["user", "Thanks"],
    ["agent", "Here it is."],
  ]);
  // A line keeps the id of its first piece, so it keeps its place as it grows.
  assert.equal(lines[0]!.id, "1");
});

test("a line stands once its last piece does, and a blank piece changes nothing", () => {
  const saying = captionLines([said("1", "user", "so what I", true), said("2", "user", "wanted to say", false), said("3", "user", "  ", true)]);
  assert.equal(saying.length, 1);
  assert.equal(saying[0]!.text, "so what I wanted to say");
  assert.equal(saying[0]!.final, false);
  assert.equal(captionLines([said("1", "user", "so what I", true), said("2", "user", "wanted to say", true)])[0]!.final, true);
  assert.deepEqual(captionLines([said("1", "agent", " ", true)]), []);
});

test("what is handed over stays with the line it was handed over in, even with no words, and a line gathers all of it", () => {
  const doc = { mediaType: "application/vnd.oci.image.manifest.v1+json", digest: `sha256:${"d".repeat(64)}`, size: 9 } as never;
  const pic = { mediaType: "application/vnd.oci.image.manifest.v1+json", digest: `sha256:${"e".repeat(64)}`, size: 9 } as never;
  const lines = captionLines([
    { ...said("1", "user", "take a look"), attachments: [doc] },
    { ...said("2", "user", ""), attachments: [pic] },
    said("3", "agent", "On it."),
  ]);
  assert.deepEqual(lines.map((line) => [line.participant, line.text, line.attachments?.length ?? 0]), [["user", "take a look", 2], ["agent", "On it.", 0]]);
  assert.deepEqual(captionLines([{ ...said("1", "user", " "), attachments: [doc] }]).map((line) => line.text), [""]);
});

test("a gallery is as square as it can be, never taller than wide", () => {
  assert.deepEqual(galleryOf(1), { columns: 1, rows: 1 });
  assert.deepEqual(galleryOf(2), { columns: 2, rows: 1 });
  assert.deepEqual(galleryOf(3), { columns: 2, rows: 2 });
  assert.deepEqual(galleryOf(4), { columns: 2, rows: 2 });
  assert.deepEqual(galleryOf(5), { columns: 3, rows: 2 });
  assert.deepEqual(galleryOf(25), { columns: 5, rows: 5 });
});

/** The orb followed through `frames` frames of `seconds` each, from `shown`, while the voice holds at `peak`. */
const followed = (shown: number, peak: number, frames: number, seconds: number): number =>
  Array.from({ length: frames }).reduce<number>((at) => orbLevel(at, peak, seconds), shown);

test("the orb swells with a voice within a syllable and settles over a breath, not flickering with each sample", () => {
  assert.equal(orbLevel(0, 0, 1 / 60), 0);
  assert.ok(followed(0, 1, 6, 1 / 60) > 0.8, "most of the way up a tenth of a second into a loud voice");
  assert.ok(followed(1, 0, 6, 1 / 60) > 0.6, "most of the way still up a tenth of a second after it stops");
  assert.ok(followed(1, 0, 60, 1 / 60) < 0.05, "at rest a second after it stops");
});

test("the orb moves the same whatever the frame rate it is drawn at", () => {
  assert.ok(Math.abs(followed(0, 0.5, 10, 0.01) - orbLevel(0, 0.5, 0.1)) < 1e-9);
  assert.ok(Math.abs(followed(0.9, 0.1, 30, 0.01) - followed(0.9, 0.1, 10, 0.03)) < 1e-9);
});

test("a quiet voice still shows, and nothing louder than full shows more than full", () => {
  assert.ok(Math.abs(followed(0, 0.25, 600, 1 / 60) - 0.5) < 1e-6);
  assert.ok(followed(0, 4, 600, 1 / 60) <= 1);
  assert.equal(orbLevel(0.4, 0, 0), 0.4);
});

test("a chat shows its messages in the order each first appeared, whatever kind each is", () => {
  const seen = new Map([["said-1", 10], ["report-1", 20], ["said-2", 30]]);
  const when = (id: string): number => seen.get(id)!;
  assert.deepEqual(byFirstSeen([{ id: "said-1" }, { id: "said-2" }, { id: "report-1" }], when).map((m) => m.id), ["said-1", "report-1", "said-2"]);
  // Two that appeared at the same moment keep the order they were given in.
  assert.deepEqual(byFirstSeen([{ id: "b" }, { id: "a" }], () => 5).map((m) => m.id), ["b", "a"]);
});

/** A key as the call is handed it, with no modifier held unless one is named. */
const press = (key: string, held: Partial<Record<"metaKey" | "ctrlKey" | "altKey", boolean>> = {}) => ({ key, metaKey: false, ctrlKey: false, altKey: false, ...held });
const free = { typing: false, onControl: false };

test("the call's keys: M, V, C and P whatever their case, Escape, and Space to talk", () => {
  assert.deepEqual(["m", "M", "v", "c", "p", "Escape", " "].map((key) => callKey(press(key), free)), ["mute", "mute", "video", "chat", "people", "close", "talk"]);
  assert.equal(callKey(press("x"), free), null);
  assert.equal(callKey(press("Enter"), free), null);
});

test("a key is the page's while the person types, and with a modifier held, so the page's own shortcuts stand", () => {
  assert.equal(callKey(press("m"), { typing: true, onControl: false }), null);
  assert.equal(callKey(press(" "), { typing: true, onControl: false }), null);
  assert.equal(callKey(press("Escape"), { typing: true, onControl: false }), null);
  for (const held of ["metaKey", "ctrlKey", "altKey"] as const) assert.equal(callKey(press("c", { [held]: true }), free), null, held);
});

test("Space presses a control the keyboard is on, and talks everywhere else; the letters work on a control too", () => {
  assert.equal(callKey(press(" "), { typing: false, onControl: true }), null);
  assert.equal(callKey(press("m"), { typing: false, onControl: true }), "mute");
});

const heard = (over: Partial<CallHeard> = {}): CallHeard => ({ connected: true, muted: false, cameraOn: true, present: [], messages: [], ...over });

test("a screen reader is told who picked up, the person muted or heard, and their camera, as each changes", () => {
  assert.equal(announcement(heard({ connected: false }), heard()), "Connected.");
  assert.equal(announcement(heard(), heard({ muted: true })), "Muted.");
  assert.equal(announcement(heard({ muted: true }), heard()), "Unmuted.");
  assert.equal(announcement(heard(), heard({ cameraOn: false })), "Camera off.");
  assert.equal(announcement(heard({ sharing: false }), heard({ sharing: true })), "Sharing screen.");
  assert.equal(announcement(heard({ sharing: true }), heard({ sharing: false })), "Stopped sharing screen.");
  assert.equal(announcement(heard(), heard()), "", "nothing changed, nothing said");
});

test("a screen reader is told who joins, who leaves, and who wrote in the chat, once each", () => {
  const one = heard({ present: ["Sub-agent 1"] });
  assert.equal(announcement(heard(), one), "Sub-agent 1 joined.");
  const done = heard({ messages: [{ id: "report-1", who: "Sub-agent 1" }] });
  assert.equal(announcement(one, done), "Sub-agent 1 left. Sub-agent 1 wrote in the chat.");
  assert.equal(announcement(done, done), "", "a message already told is not told again");
});

test("what was handed over on a call is what a citation in its chat resolves against, each root once, in the order shared", () => {
  const paper = { digest: `sha256:${"a".repeat(64)}`, mediaType: "application/pdf" } as unknown as Attachment;
  const clip = { digest: `sha256:${"b".repeat(64)}`, mediaType: "video/mp4" } as unknown as Attachment;
  const lines = captionLines([
    { id: "1", participant: "user", text: "Here is the paper", final: true, attachments: [paper] },
    { id: "2", participant: "agent", text: "Got it.", final: true },
    { id: "3", participant: "user", text: "and the clip, and the paper again", final: true, attachments: [clip, paper] },
  ]);
  assert.deepEqual(sharedDigests(lines), [paper.digest, clip.digest]);
  // A sub-agent's report cites the paper by the name media gives it; the call's scope resolves it.
  assert.equal(resolvePrefix(attachmentId(paper), sharedDigests(lines)), paper.digest);
  assert.deepEqual(sharedDigests([]), []);
});

test("video plan: camera starts off, starts when ready, and stops when turned off", () => {
  const base = { cameraOn: false, cameraReady: false, screenOn: false, active: null, videoAvailable: true } as const;
  assert.deepEqual(planVideo(base), { active: null, stop: false });
  assert.deepEqual(planVideo({ ...base, cameraOn: true, cameraReady: true }), { active: "camera", start: "camera", stop: false });
  assert.deepEqual(planVideo({ ...base, cameraOn: true, cameraReady: true, active: "camera" }), { active: "camera", stop: false });
  assert.deepEqual(planVideo({ ...base, cameraOn: false, cameraReady: true, active: "camera" }), { active: null, stop: true });
  assert.deepEqual(planVideo({ ...base, cameraOn: true, cameraReady: false, active: "camera" }), { active: null, stop: true });
});

test("video plan: screen replaces camera while sharing and camera returns cleanly when sharing stops", () => {
  const camera = { cameraOn: true, cameraReady: true, active: "camera", videoAvailable: true } as const;
  assert.deepEqual(planVideo({ ...camera, screenOn: true }), { active: "screen", start: "screen", stop: false });
  assert.deepEqual(planVideo({ ...camera, screenOn: true, active: "screen" }), { active: "screen", stop: false });
  assert.deepEqual(planVideo({ ...camera, screenOn: false, active: "screen" }), { active: "camera", start: "camera", stop: false });
  assert.deepEqual(planVideo({ ...camera, cameraOn: false, screenOn: true, active: "screen" }), { active: "screen", stop: false });
  assert.deepEqual(planVideo({ ...camera, cameraOn: false, screenOn: false, active: "screen" }), { active: null, stop: true });
});

test("a source change does not latch the old source's error onto the newly selected source", () => {
  const screen = latchVideoFailure({ previousSource: null, failedSource: null, errorAtSource: undefined, previousVideo: null }, { sourceKey: "screen:1", error: undefined, video: "screen" });
  assert.equal(screen.failedSource, null);
  // The share fails and is stopped before the effect sees the failure: the source is now camera and video is null.
  const switched = latchVideoFailure(screen, { sourceKey: "camera:2", error: "screen failed", video: null });
  assert.equal(switched.failedSource, null, "camera is not marked failed by the old screen error");
  const camera = latchVideoFailure(switched, { sourceKey: "camera:2", error: "screen failed", video: null });
  assert.equal(camera.failedSource, null, "the unchanged camera source is not latched by the same old error");
  const failed = latchVideoFailure({ ...camera, errorAtSource: undefined, previousVideo: "camera" }, { sourceKey: "camera:2", error: "camera failed", video: null });
  assert.equal(failed.failedSource, "camera:2", "a new failure on the selected source latches it");
});

test("camera video is selected only from a live track", () => {
  const live = { readyState: "live" } as unknown as MediaStreamTrack;
  const ended = { readyState: "ended" } as unknown as MediaStreamTrack;
  const stream = (track: MediaStreamTrack): MediaStream => ({ getVideoTracks: () => [track] }) as unknown as MediaStream;
  assert.equal(liveCameraTrack(stream(live)), live);
  assert.equal(liveCameraTrack(stream(ended)), null);
  assert.equal(liveCameraTrack(null), null);
});

test("video plan: an OS-ended share or an unavailable call ends video without starting another source", () => {
  const base = { cameraOn: false, cameraReady: false, screenOn: false, active: "screen", videoAvailable: true } as const;
  assert.deepEqual(planVideo(base), { active: null, stop: true });
  assert.deepEqual(planVideo({ ...base, screenOn: true, videoAvailable: false }), { active: null, stop: true });
  assert.deepEqual(planVideo({ ...base, active: null, videoAvailable: false }), { active: null, stop: false });
});
