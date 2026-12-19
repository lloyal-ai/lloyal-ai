/**
 * the tones of a call.
 *
 * The ring a caller hears until the call is answered, two quick notes when someone joins the call or leaves it,
 * and the tone of a call that has ended. All are made here in the view, from the audio device alone: none is on a
 * stream, since each says something of the call itself and nothing a participant said.
 */
import { useEffect, useRef } from "react";

/** One pip of a tone: the notes sounded together in it, in hertz; when it starts within the tone and how long it
 *  lasts, in seconds. */
interface Pip { readonly notes: readonly number[]; readonly at: number; readonly lasts: number }
type Tone = readonly Pip[];

/** The same notes together, at each of these starts. */
const repeated = (notes: readonly number[], lasts: number, starts: readonly number[]): Tone => starts.map((at) => ({ notes, at, lasts }));
/** One note after another, a breath between them. */
const inTurn = (notes: readonly number[], lasts: number, breath: number): Tone => notes.map((hertz, i) => ({ notes: [hertz], at: i * (lasts + breath), lasts }));

/** The ring: two notes together, twice, then a rest; a cycle every `RING_EVERY` seconds. */
const RING = repeated([400, 450], 0.4, [0, 0.6]);
const RING_EVERY = 3;
/** A call that has ended: three short pips. */
const ENDED = repeated([480, 620], 0.12, [0, 0.2, 0.4]);
/** Someone joined: two quick notes, rising. Someone left: the same two, falling. Under a fifth of a second. */
const TWO_NOTES = [660, 880] as const;
const CHANGE = { joined: inTurn(TWO_NOTES, 0.08, 0.02), left: inTurn([...TWO_NOTES].reverse(), 0.08, 0.02) } as const;

/** How long a pip takes to fade in and out, so it does not click, in seconds; how loud a tone is beside a voice;
 *  and how far ahead of the device's clock a tone is placed, so its first pip is not late. */
const FADE = 0.02, LEVEL = 0.05, AHEAD = 0.05;

const lengthOf = (tone: Tone): number => Math.max(...tone.map((pip) => pip.at + pip.lasts));

/** An audio device tones are sounded on, through one gain that fades whatever is sounding at once. */
interface Device { readonly audio: AudioContext; readonly out: GainNode }

/** A device of this page's; null where the page has none to sound a tone on. */
function device(): Device | null {
  if (typeof AudioContext === "undefined") return null;
  const audio = new AudioContext();
  const out = audio.createGain();
  out.connect(audio.destination);
  return { audio, out };
}

/** Place a tone on a device, from `from` on the device's own clock: each pip its notes together, faded in and out. */
function place({ audio, out }: Device, tone: Tone, from: number): void {
  for (const { notes, at, lasts } of tone) {
    const begins = from + at, ends = begins + lasts;
    const pip = audio.createGain();
    pip.gain.value = 0;
    pip.gain.setValueAtTime(0, begins);
    pip.gain.linearRampToValueAtTime(LEVEL, begins + FADE);
    pip.gain.setValueAtTime(LEVEL, ends - FADE);
    pip.gain.linearRampToValueAtTime(0, ends);
    pip.connect(out);
    for (const hertz of notes) {
      const note = audio.createOscillator();
      note.frequency.value = hertz;
      note.connect(pip);
      note.start(begins);
      note.stop(ends);
    }
  }
}

/** Let a device go, once what it was sounding is over. */
const letGo = ({ audio }: Device, afterSeconds: number): void => {
  setTimeout(() => { audio.close().catch(() => undefined); }, afterSeconds * 1000);
};

/** Sound a tone once, on a device of its own. */
function sound(tone: Tone): void {
  const on = device();
  if (!on) return;
  place(on, tone, on.audio.currentTime + AHEAD);
  letGo(on, AHEAD + lengthOf(tone) + 0.1);
}

/** Ring for as long as `ringing` holds. */
export function useRingback(ringing: boolean): void {
  useEffect(() => {
    const on = ringing ? device() : null;
    if (!on) return undefined;
    // Each cycle is placed on the device's own clock a moment before it is due, so the ring keeps its time.
    const began = on.audio.currentTime + AHEAD;
    let cycles = 0;
    const next = (): void => { place(on, RING, began + cycles * RING_EVERY); cycles += 1; };
    next();
    const timer = setInterval(next, RING_EVERY * 1000);
    return () => {
      clearInterval(timer);
      // Picked up in the middle of a pip: it fades, then the device is let go.
      on.out.gain.setTargetAtTime(0, on.audio.currentTime, FADE / 2);
      letGo(on, FADE * 4);
    };
  }, [ringing]);
}

/** Sound the tone of a call that has ended, once, each time `onCall` stops holding. */
export function useEndedTone(onCall: boolean): void {
  const was = useRef(onCall);
  useEffect(() => {
    const ended = was.current && !onCall;
    was.current = onCall;
    if (ended) sound(ENDED);
  }, [onCall]);
}

/** What changed in who is on a call between two readings of it: someone joined, someone left, or neither. One
 *  leaving as another joins is heard as the join. `null` is no call at all, and a call that begins or ends is
 *  neither: those have tones of their own. */
export function joinedOrLeft(before: readonly number[] | null, now: readonly number[] | null): keyof typeof CHANGE | null {
  if (!before || !now) return null;
  if (now.some((who) => !before.includes(who))) return "joined";
  return before.some((who) => !now.includes(who)) ? "left" : null;
}

/** Sound a join or a leave each time who is on the call changes. `present` names each one on it; null is no call. */
export function useJoinAndLeaveTones(present: readonly number[] | null): void {
  const was = useRef(present);
  const names = present?.join(",") ?? null;
  useEffect(() => {
    const change = joinedOrLeft(was.current, present);
    was.current = present;
    if (change) sound(CHANGE[change]);
    // `names` says who is present; the list itself is made anew at every render.
  }, [names]);
}
