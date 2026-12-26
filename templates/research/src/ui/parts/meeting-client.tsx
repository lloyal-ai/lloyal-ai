/**
 * the parts of a meeting client, drawn the way people know one.
 * Tiles on a stage, a ring on whoever is speaking, a toolbar along the bottom, and a panel docked at the side for
 * the participants or the chat, in a speaker view or a gallery.
 *
 * They know nothing of the app that uses them: who is on the call, what each is doing and what each control does
 * are handed in. So is what each of the call's keys does; which keys a call answers is the parts' own, as a meeting
 * client's are, and a screen reader hears what changes on the call from a status line the frame keeps. They hold no colour of their own either. Every colour is the harness's theme, read from the
 * `--harness-*` register the platform's other parts read, or mixed from it, so they wear whatever theme the
 * harness sets. The stage is the theme's foreground, which gives a light theme the dark call meeting clients have;
 * a panel at the side is the theme's page, as a meeting client's panels follow its app.
 */
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import type { Caption } from "@lloyal-labs/ui";

/** The theme, as the call reads it: the register, and what is mixed from it. Where a harness sets no register the
 *  system's own colours stand in. */
const FG = "var(--harness-fg, CanvasText)";
const BG = "var(--harness-bg, Canvas)";
const ACCENT = "var(--harness-accent, AccentColor)";
const MUTED = "var(--harness-muted, GrayText)";
const RULE = "var(--harness-rule, GrayText)";
const GROUND = "var(--harness-ground, Canvas)";
const FONT = "var(--harness-font, system-ui, sans-serif)";
const mix = (a: string, share: number, b: string): string => `color-mix(in srgb, ${a} ${share}%, ${b})`;
const THEME = {
  stage: FG,
  tile: mix(FG, 86, BG),
  raised: mix(FG, 78, BG),
  bar: mix(FG, 93, BG),
  text: BG,
  dim: mix(BG, 62, FG),
  label: mix(FG, 72, "transparent"),
  ring: ACCENT,
  glow: mix(ACCENT, 45, "transparent"),
} as const;

// ── What the parts are handed ─────────────────────────────────────────────────

/** A participant as a tile shows it. */
export interface Participant {
  /** Unique on the call. */
  key: string;
  name: string;
  /** What it is doing now, in a few words, after its name; nothing when that goes without saying. */
  doing?: string;
  /** What stands in for its video: a picture, initials, a mark. */
  avatar: ReactNode;
  /** Its live video, shown in place of the avatar. */
  video?: MediaStream | null;
  /** A self-view is shown as a mirror is. */
  mirrored?: boolean;
  speaking?: boolean;
  muted?: boolean;
  /** Something is under way for it: a lamp beside what it is doing. */
  busy?: boolean;
  /** Choosing its tile opens what stands behind it. */
  onChoose?: () => void;
  chosen?: boolean;
}

/** One stretch of the call's captions: what one participant said before anyone else spoke, and what they handed
 *  over while they did. */
export interface CaptionLine {
  id: string;
  participant: string;
  text: string;
  final: boolean;
  attachments?: Caption["attachments"];
}

/** The two ways a stage is laid out: one participant large with the others in a strip above, or everyone alike. */
export type StageView = "speaker" | "gallery";

/** What a key on a call does: mute or unmute, turn the camera on or off, open or close the chat or the
 *  participants, close the panel that is open, or talk for as long as it is held. */
export type CallKey = "mute" | "video" | "chat" | "people" | "close" | "talk";

/** The keys a call answers, as a meeting client's: a letter whatever its case, Escape, and Space. */
export const CALL_KEYS: Readonly<Record<string, CallKey>> = { m: "mute", v: "video", c: "chat", p: "people", Escape: "close", " ": "talk" };

/** The keys that act for as long as they are held, rather than once when pressed. */
const HELD: ReadonlySet<CallKey> = new Set<CallKey>(["talk"]);

/** What the call knows of the person and the people on it, as far as a screen reader is told when it changes. */
export interface CallHeard {
  /** Someone has picked up. */
  connected: boolean;
  muted: boolean;
  cameraOn: boolean;
  /** Whether the person is sharing their screen. */
  sharing?: boolean;
  /** Who else is on the call now, by name, besides the person and whoever they called. */
  present: readonly string[];
  /** Messages in the chat a screen reader is told of as they arrive, by who wrote them. */
  messages: readonly { id: string; who: string }[];
}

// ── Pure derivations ──────────────────────────────────────────────────────────

/** The call's captions as lines: what one participant says before another speaks is one line, however many
 *  pieces it was captioned in, with everything they handed over meanwhile. A line stands once its last piece does.
 *  A piece with no words and nothing handed over adds nothing. */
export function captionLines(captions: readonly CaptionLine[]): CaptionLine[] {
  const lines: CaptionLine[] = [];
  for (const caption of captions) {
    const text = caption.text.trim();
    const handed = caption.attachments ?? [];
    if (!text && handed.length === 0) continue;
    const last = lines[lines.length - 1];
    if (last && last.participant === caption.participant) {
      const attachments = [...(last.attachments ?? []), ...handed];
      lines[lines.length - 1] = {
        ...last, text: [last.text, text].filter(Boolean).join(" "), final: caption.final,
        ...(attachments.length > 0 ? { attachments } : {}),
      };
    } else {
      lines.push({ id: caption.id, participant: caption.participant, text, final: caption.final, ...(handed.length > 0 ? { attachments: handed } : {}) });
    }
  }
  return lines;
}

/** Everything handed over on a call, by digest, each root once in the order it was first shared: what a citation
 *  in the call's chat may name. */
export const sharedDigests = (lines: readonly CaptionLine[]): string[] =>
  [...new Set(lines.flatMap((line) => (line.attachments ?? []).map((root) => root.digest)))];

/** How long the orb takes to follow a voice, in seconds: it swells within a syllable and settles over a breath. */
const ORB_RISE_SECONDS = 0.05;
const ORB_FALL_SECONDS = 0.3;

/** How full the orb is drawn, from how full it was `seconds` ago and how loud the voice it follows is now, from 0 to
 *  1. It rises to a louder voice quickly and falls back slowly, so it moves with speech rather than flickering with
 *  each sample, and the same whatever the frame rate. It follows the square root of the voice's level, so a quiet
 *  voice still shows. */
export function orbLevel(shown: number, peak: number, seconds: number): number {
  const target = Math.sqrt(Math.min(1, Math.max(0, peak)));
  const pace = target > shown ? ORB_RISE_SECONDS : ORB_FALL_SECONDS;
  return target + (shown - target) * Math.exp(-Math.max(0, seconds) / pace);
}

/** A chat's messages in the order each first appeared, whatever kind each is: `when` says when one was first seen.
 *  Two seen at the same moment keep the order they were given in. */
export function byFirstSeen<M extends { id: string }>(messages: readonly M[], when: (id: string) => number): M[] {
  return messages.map((message, i) => ({ message, i, at: when(message.id) })).sort((a, b) => a.at - b.at || a.i - b.i).map(({ message }) => message);
}

/** What a key pressed on a call does, or null when it is the page's: while typing in a field, with ⌘, Ctrl or Alt
 *  held, so the page's own shortcuts stand, or Space on a control reached by keyboard, which it presses. */
export function callKey(press: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean }, at: { typing: boolean; onControl: boolean }): CallKey | null {
  if (press.metaKey || press.ctrlKey || press.altKey || at.typing) return null;
  const key = CALL_KEYS[keyName(press.key)] ?? null;
  return key === "talk" && at.onControl ? null : key;
}
/** A key by the name the table knows it by: a letter in lower case, any other key as it is. */
const keyName = (key: string): string => (key.length === 1 ? key.toLowerCase() : key);

/** What a screen reader is told of a change on the call, from what the call was to what it is: whoever picked up,
 *  the person muted or heard, their camera, who joined and who left, and who wrote in the chat. Empty when nothing
 *  it is told of changed. */
export function announcement(was: CallHeard, now: CallHeard): string {
  const seen = new Set(was.messages.map((message) => message.id));
  return [
    !was.connected && now.connected ? "Connected." : "",
    was.muted !== now.muted ? (now.muted ? "Muted." : "Unmuted.") : "",
    was.cameraOn !== now.cameraOn ? (now.cameraOn ? "Camera on." : "Camera off.") : "",
    was.sharing !== now.sharing ? (now.sharing ? "Sharing screen." : "Stopped sharing screen.") : "",
    ...now.present.filter((name) => !was.present.includes(name)).map((name) => `${name} joined.`),
    ...was.present.filter((name) => !now.present.includes(name)).map((name) => `${name} left.`),
    ...now.messages.filter((message) => !seen.has(message.id)).map((message) => `${message.who} wrote in the chat.`),
  ].filter(Boolean).join(" ");
}

/** The video source a call should carry after a camera/screen change. */
export type MeetingVideoSource = "camera" | "screen";

export interface VideoPlanInput {
  /** The person wants their camera on. */
  cameraOn: boolean;
  /** Their local camera stream has a video track. */
  cameraReady: boolean;
  /** A screen share is open locally. */
  screenOn: boolean;
  /** What the call is carrying now. */
  active: MeetingVideoSource | null;
  /** Whether the call can carry video here. */
  videoAvailable: boolean;
}

export interface VideoPlan {
  /** What the call should carry after the change. */
  active: MeetingVideoSource | null;
  /** Source to start when the active source changes to one of the two. */
  start?: MeetingVideoSource;
  /** Whether the active source should be stopped. */
  stop: boolean;
}

/** Resolve which video source the call should carry: screen while sharing, otherwise camera when on and ready;
 *  nothing when video is unavailable or neither source is ready. */
export function planVideo({ cameraOn, cameraReady, screenOn, active, videoAvailable }: VideoPlanInput): VideoPlan {
  const wanted: MeetingVideoSource | null = !videoAvailable ? null : screenOn ? "screen" : cameraOn && cameraReady ? "camera" : null;
  if (wanted === active) return { active: wanted, stop: false };
  if (wanted === null) return { active: null, stop: true };
  return { active: wanted, start: wanted, stop: false };
}

/** The refs a call keeps to latch a failed video source without retrying it forever. */
export interface VideoFailureState {
  previousSource: string | null;
  failedSource: string | null;
  errorAtSource: string | null | undefined;
  previousVideo: string | null;
}

/** Advance the failed-source latch for one video effect run. A source change clears the old latch and never
 *  attributes the old source's shutdown error to the new one; a new error or a video that drops to null while the
 *  same source is selected latches that source. */
export function latchVideoFailure(
  state: VideoFailureState,
  next: { sourceKey: string | null; error: string | null | undefined; video: string | null },
): VideoFailureState {
  const sourceChanged = next.sourceKey !== state.previousSource;
  let failedSource = state.failedSource;
  let errorAtSource = state.errorAtSource;
  if (sourceChanged) {
    failedSource = null;
    errorAtSource = next.error;
  } else if (next.sourceKey && ((next.error && next.error !== errorAtSource) || (state.previousVideo !== null && next.video === null && next.error))) {
    failedSource = next.sourceKey;
    errorAtSource = next.error;
  }
  return { previousSource: next.sourceKey, failedSource, errorAtSource, previousVideo: next.video };
}

/** How a gallery of `count` tiles is laid out: as square as it can be, wider than tall. */
export function galleryOf(count: number): { columns: number; rows: number } {
  const columns = Math.max(1, Math.ceil(Math.sqrt(count)));
  return { columns, rows: Math.max(1, Math.ceil(count / columns)) };
}

// ── The camera ────────────────────────────────────────────────────────────────

/** The live video track of a local camera stream, if any; an ended track is not a usable source. */
export function liveCameraTrack(stream: MediaStream | null): MediaStreamTrack | null {
  const track = stream?.getVideoTracks()[0] ?? null;
  return track?.readyState === "live" ? track : null;
}

/** The person's camera while `on` holds: its stream once it is open, and why not when it cannot be. Let go when
 *  `on` stops holding or the view goes. */
export function useCamera(on: boolean): { stream: MediaStream | null; refused: string | null } {
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  useEffect(() => {
    if (!on) return undefined;
    let held: MediaStream | null = null;
    let gone = false;
    const devices = (globalThis as { navigator?: Navigator }).navigator?.mediaDevices;
    if (!devices?.getUserMedia) {
      setRefused("This view has no camera.");
      return undefined;
    }
    setRefused(null);
    devices.getUserMedia({ video: true, audio: false }).then(
      (opened) => {
        if (gone) { for (const track of opened.getTracks()) track.stop(); return; }
        held = opened;
        const video = opened.getVideoTracks()[0];
        video?.addEventListener("ended", onEnded);
        setStream(opened);
      },
      (error: unknown) => {
        if (!gone) setRefused(error instanceof Error && error.name === "NotAllowedError" ? "The camera is not allowed for this app." : "The camera could not be opened.");
      },
    );
    function onEnded(): void { if (!gone) setStream(null); }
    return () => {
      gone = true;
      for (const track of held?.getTracks() ?? []) {
        track.removeEventListener?.("ended", onEnded);
        track.stop();
      }
      setStream(null);
    };
  }, [on]);
  return { stream, refused };
}

// ── The keys, and what a screen reader hears ──────────────────────────────────

/** What a key's target is, for {@link callKey}: a field being typed in, or a control the keyboard has reached. */
const TYPING = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";
const CONTROL = "button, [role='button'], a[href], summary";

/** The call's keys, while the view holds: each does what `actions` hands it, called with true when it is pressed
 *  and, for a key that is held, with false when it is let go or the window loses focus. A held key's press and
 *  release are the call's alone, so Space neither scrolls the page nor presses a control the mouse last chose. */
export function useCallKeys(actions: Partial<Record<CallKey, (down: boolean) => void>>): void {
  const latest = useRef(actions);
  useEffect(() => { latest.current = actions; });
  useEffect(() => {
    const held = new Set<CallKey>();
    const release = (key: CallKey): void => { if (held.delete(key)) latest.current[key]?.(false); };
    const pressed = (e: globalThis.KeyboardEvent): void => {
      const target = e.target instanceof Element ? e.target : null;
      const key = callKey(e, { typing: target?.closest(TYPING) != null, onControl: target?.matches(CONTROL) === true && target.matches(":focus-visible") });
      if (!key || !latest.current[key]) return;
      if (HELD.has(key)) { e.preventDefault(); e.stopPropagation(); }
      if (e.repeat || held.has(key)) return;
      if (HELD.has(key)) held.add(key);
      latest.current[key]?.(true);
    };
    const letGo = (e: globalThis.KeyboardEvent): void => {
      const key = CALL_KEYS[keyName(e.key)];
      if (!key || !held.has(key)) return;
      e.preventDefault();
      e.stopPropagation();
      release(key);
    };
    const away = (): void => { for (const key of [...held]) release(key); };
    window.addEventListener("keydown", pressed, true);
    window.addEventListener("keyup", letGo, true);
    window.addEventListener("blur", away);
    return () => {
      away();
      window.removeEventListener("keydown", pressed, true);
      window.removeEventListener("keyup", letGo, true);
      window.removeEventListener("blur", away);
    };
  }, []);
}

/** What a screen reader is told now: the last change on the call, said once. Nothing at first: what the call is
 *  when the view opens is on the screen. */
export function useAnnouncement(now: CallHeard): string {
  const was = useRef(now);
  const [said, setSaid] = useState("");
  const key = JSON.stringify(now);
  useEffect(() => {
    const change = announcement(was.current, now);
    was.current = now;
    if (change) setSaid(change);
  }, [key]);
  return said;
}

// ── The parts ─────────────────────────────────────────────────────────────────

/** A live video, as a tile shows it: filling the tile, mirrored for a self-view. */
function Video({ stream, mirrored }: { stream: MediaStream; mirrored: boolean }): ReactElement {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.srcObject = stream;
  }, [stream]);
  return <video ref={ref} autoPlay muted playsInline style={{ ...S.video, ...(mirrored ? S.mirrored : null) }} />;
}

/** What a voice on the call is doing, as its orb shows it. */
export type OrbDoing = "joining" | "listening" | "thinking" | "speaking";

/**
 * A voice's picture on a call, the orb a voice assistant shows while it talks with you: a sphere of the theme's accent
 * whose colours flow, slowly while it listens and faster while it thinks, that swells and glows with the voice it
 * follows, and pulses while it joins. `level` says how loud that voice is now, from 0 to 1; the orb reads it each time it draws,
 * not as state, since it changes faster than a view renders. Where motion is reduced it stays still and only its
 * glow follows the voice.
 */
export function VoiceOrb({ doing, level }: { doing: OrbDoing; level: () => number }): ReactElement {
  const orb = useRef<HTMLDivElement>(null);
  const read = useRef(level);
  useEffect(() => { read.current = level; });
  useEffect(() => {
    let frame = 0;
    let shown = 0;
    let drawn = "";
    let last = performance.now();
    const draw = (now: number): void => {
      shown = orbLevel(shown, read.current(), (now - last) / 1000);
      last = now;
      const next = shown.toFixed(3);
      if (next !== drawn) orb.current?.style.setProperty("--orb-level", (drawn = next));
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <div ref={orb} className="orb" data-doing={doing} aria-hidden="true">
      <style>{ORB_CSS}</style>
      <div className="orb-halo" />
      <div className="orb-body">
        <div className="orb-flow" />
        <div className="orb-cloud orb-cloud-light" />
        <div className="orb-cloud orb-cloud-warm" />
      </div>
    </div>
  );
}

/** The orb's look, in the call's colours: the accent, flowing with a warmer and a cooler turn of itself and clouds
 *  of it lightened toward the call's text, which brighten where they cross. The turns are the accent's own hue moved
 *  each way, so any accent flows in its neighbours. It is a third of the tile it stands in, and never larger than
 *  a glance needs. */
const ORB_CSS = `
  .orb { --orb-level: 0; --orb-accent: ${ACCENT}; --orb-text: ${THEME.text};
    --orb-warm: oklch(from var(--orb-accent) calc(l + .06) c calc(h + 42));
    --orb-cool: oklch(from var(--orb-accent) l c calc(h - 48));
    --orb-light: color-mix(in oklch, var(--orb-accent) 45%, var(--orb-text));
    position: relative; height: 32%; max-height: 220px; aspect-ratio: 1; }
  .orb-halo { position: absolute; inset: -22%; border-radius: 50%; filter: blur(18px);
    background: radial-gradient(circle, color-mix(in oklch, var(--orb-warm) 55%, transparent) 0%, color-mix(in oklch, var(--orb-accent) 20%, transparent) 45%, transparent 70%);
    opacity: calc(.45 + var(--orb-level) * .55); transform: scale(calc(.9 + var(--orb-level) * .55)); }
  .orb-body { position: absolute; inset: 0; border-radius: 50%; overflow: hidden; isolation: isolate; background: var(--orb-accent);
    box-shadow: inset 0 0 14px color-mix(in oklch, var(--orb-text) 30%, transparent);
    transform: scale(calc(1 + var(--orb-level) * .16)); }
  .orb-flow { position: absolute; inset: -30%; filter: blur(16px); animation: orb-turn 14s linear infinite;
    background: conic-gradient(var(--orb-accent), var(--orb-warm), var(--orb-light), var(--orb-cool), var(--orb-accent), var(--orb-warm), var(--orb-accent)); }
  .orb-cloud { position: absolute; width: 75%; height: 75%; left: 12%; top: 12%; border-radius: 50%; filter: blur(14px); mix-blend-mode: screen; }
  .orb-cloud-light { background: radial-gradient(circle, var(--orb-light) 0%, transparent 62%); animation: orb-drift-light 9s ease-in-out infinite; }
  .orb-cloud-warm { background: radial-gradient(circle, var(--orb-warm) 0%, transparent 60%); animation: orb-drift-warm 13s ease-in-out infinite; }
  .orb[data-doing="joining"] { animation: orb-ring 1.4s ease-in-out infinite; }
  .orb[data-doing="listening"] { animation: orb-breathe 5s ease-in-out infinite; }
  .orb[data-doing="thinking"] { animation: orb-breathe 2.4s ease-in-out infinite; }
  .orb[data-doing="thinking"] .orb-flow { animation-duration: 3.5s; }
  .orb[data-doing="thinking"] .orb-cloud-light { animation-duration: 3s; }
  .orb[data-doing="thinking"] .orb-cloud-warm { animation-duration: 4.5s; }
  .orb[data-doing="speaking"] .orb-flow { animation-duration: 6s; }
  .orb[data-doing="speaking"] .orb-cloud-light { animation-duration: 4s; }
  .orb[data-doing="speaking"] .orb-cloud-warm { animation-duration: 6s; }
  @keyframes orb-turn { to { transform: rotate(1turn); } }
  @keyframes orb-drift-light { 0%, 100% { transform: translate(-28%, -22%) scale(.9); } 33% { transform: translate(30%, -8%) scale(1.1); } 66% { transform: translate(4%, 30%) scale(.95); } }
  @keyframes orb-drift-warm { 0%, 100% { transform: translate(28%, 26%) scale(1); } 50% { transform: translate(-26%, 6%) scale(1.15); } }
  @keyframes orb-breathe { 50% { transform: scale(.95); } }
  @keyframes orb-ring { 50% { transform: scale(.88); opacity: .7; } }
  @media (prefers-reduced-motion: reduce) {
    .orb, .orb-flow, .orb-cloud { animation: none !important; }
    .orb-body, .orb-halo { transform: none; }
  }
`;

/** A microphone, struck through when it is off. */
export function MicIcon({ off = false, size = 16 }: { off?: boolean; size?: number }): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      <rect x="5.5" y="1.5" width="5" height="8" rx="2.5" />
      <path d="M3 7.5a5 5 0 0 0 10 0M8 12.5v2" />
      {off && <path d="M2 2l12 12" />}
    </svg>
  );
}

/** A camera, struck through when it is off. */
export function CameraIcon({ off = false, size = 18 }: { off?: boolean; size?: number }): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="1.5" y="4.5" width="10.5" height="9" rx="2" />
      <path d="M12 8l4.5-2.5v7L12 10" />
      {off && <path d="M2 2l14 14" />}
    </svg>
  );
}

/** A speech bubble, for the chat. */
export function ChatIcon({ size = 18 }: { size?: number }): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 3.5h13v8.5H8l-3.5 3v-3h-2z" />
    </svg>
  );
}

/** People, for the participants. */
export function PeopleIcon({ size = 18 }: { size?: number }): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      <circle cx="6.5" cy="6" r="2.6" />
      <path d="M1.8 15c.6-2.6 2.4-4 4.7-4s4.1 1.4 4.7 4" />
      <circle cx="12.5" cy="6.5" r="2.1" />
      <path d="M12 11c1.9 0 3.4 1.2 4 3.4" />
    </svg>
  );
}

/** A screen with an arrow up out of it, for sharing one. */
export function ShareIcon({ size = 18 }: { size?: number }): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="1.5" y="3" width="15" height="10.5" rx="1.8" />
      <path d="M9 10.5v-5M6.8 7.6L9 5.4l2.2 2.2M6 16h6" />
    </svg>
  );
}

/** A lamp, for an agent that thinks before it answers. */
export function ThinkIcon({ size = 18 }: { size?: number }): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6.6 12.5c0-1.7-2.6-2.7-2.6-5.6a5 5 0 0 1 10 0c0 2.9-2.6 3.9-2.6 5.6z" />
      <path d="M7 15.2h4" />
    </svg>
  );
}

/** One participant: its video or its avatar, its name with a struck microphone when it is not heard, what it is
 *  doing, and a ring while it speaks. The ring's colour is always set whole, so a ring that goes out goes out. */
export function Tile({ participant: p, size = "full" }: { participant: Participant; size?: "full" | "strip" }): ReactElement {
  const choosable = p.onChoose !== undefined;
  const ring = p.speaking ? THEME.ring : p.chosen ? THEME.text : "transparent";
  return (
    <div
      className="call-tile"
      style={{ ...S.tile, outlineColor: ring, ...(p.speaking ? S.speaking : null), ...(choosable ? S.choosable : null) }}
      {...(choosable ? { role: "button", tabIndex: 0, title: `Show what ${p.name} is doing`, onClick: p.onChoose, onKeyDown: (e: KeyboardEvent) => { if (e.key === "Enter" || e.key === " ") p.onChoose?.(); } } : {})}
    >
      {p.video ? <Video stream={p.video} mirrored={p.mirrored ?? false} /> : <div style={{ ...S.avatarBox, ...(size === "strip" ? S.avatarSmall : null) }}>{p.avatar}</div>}
      <div style={{ ...S.nameTag, ...(size === "strip" ? S.nameTagSmall : null) }}>
        {p.muted && <span style={S.struck}><MicIcon off size={size === "strip" ? 11 : 13} /></span>}
        <span style={S.name}>{p.name}</span>
        {p.doing && <span style={S.doing}>{p.busy && <span className="fn-lamp" style={S.lamp} />}{p.doing}</span>}
      </div>
    </div>
  );
}

/** The participants on a stage: in a speaker view, the one named `featured` large and the rest in a strip above;
 *  in a gallery, everyone alike, as square a grid as fits. */
export function Stage({ participants, view, featured }: {
  participants: readonly Participant[];
  view: StageView;
  featured?: string;
}): ReactElement {
  const main = view === "speaker" ? participants.find((p) => p.key === featured) ?? participants[0] : undefined;
  const strip = main ? participants.filter((p) => p !== main) : [];
  const { columns, rows } = galleryOf(participants.length);
  return (
    <div style={S.stage}>
      {main ? (
        <>
          {strip.length > 0 && (
            <div style={S.strip}>
              {strip.map((p) => <div key={p.key} style={S.stripCell}><Tile participant={p} size="strip" /></div>)}
            </div>
          )}
          <div style={S.fit}>
            <div style={S.featured}><Tile participant={main} /></div>
          </div>
        </>
      ) : (
        <div style={S.fit}>
          <div style={{ ...S.gallery, gridTemplateColumns: `repeat(${columns}, ${cellWidth(columns, rows)})` }}>
            {participants.map((p) => <Tile key={p.key} participant={p} />)}
          </div>
        </div>
      )}
    </div>
  );
}

/** How wide a gallery's tile is: as wide as its column allows, and no taller than its row allows. */
const cellWidth = (columns: number, rows: number): string =>
  `min(calc((100cqw - ${(columns - 1) * GAP}px) / ${columns}), calc((100cqh - ${(rows - 1) * GAP}px) / ${rows} * 16 / 9))`;
const GAP = 10;

/** One message in a chat: who, when, and what, dim while it is still being said. */
export function ChatMessage({ who, at, saying = false, children }: { who: string; at: string; saying?: boolean; children: ReactNode }): ReactElement {
  return (
    <div style={S.message}>
      <div style={S.messageHead}><b style={S.messageWho}>{who}</b><span style={S.messageAt}>{at}</span></div>
      <div style={{ ...S.messageBody, ...(saying ? S.messageSaying : null) }}>{children}</div>
    </div>
  );
}

/** A control on the toolbar: an icon over its label, lit while `on`, and dimmed when it cannot be used. Its key,
 *  when it has one, is in its tooltip and told to a screen reader; `name` is what a screen reader calls it, when its
 *  label and badge alone would not say enough, and begins with the label. */
export function BarButton({ icon, label, onPress, on = false, disabled = false, title, badge, shortcut, name }: {
  icon: ReactNode;
  label: string;
  onPress?: () => void;
  on?: boolean;
  disabled?: boolean;
  title?: string;
  badge?: number;
  shortcut?: string;
  name?: string;
}): ReactElement {
  return (
    <button
      type="button"
      style={{ ...S.barButton, ...(on ? S.barButtonOn : null), ...(disabled ? S.barButtonOff : null) }}
      disabled={disabled}
      aria-pressed={on}
      aria-label={name}
      aria-keyshortcuts={shortcut}
      title={title ?? (shortcut ? `${label} (${shortcut})` : label)}
      onClick={onPress}
    >
      <span style={S.barIcon}>{icon}{badge !== undefined && badge > 0 && <span style={S.badge} aria-hidden="true">{badge}</span>}</span>
      <span>{label}</span>
    </button>
  );
}

/** The toolbar: the person's own controls at the left, the call's in the middle, and leaving at the right. */
export function Toolbar({ own, call, leave }: { own: ReactNode; call: ReactNode; leave: ReactNode }): ReactElement {
  return (
    <div style={S.toolbar}>
      <div style={S.toolbarSide}>{own}</div>
      <div style={S.toolbarMiddle}>{call}</div>
      <div style={{ ...S.toolbarSide, justifyContent: "flex-end" }}>{leave}</div>
    </div>
  );
}

/** Leaving the call, with how long it has been on. `name` is what a screen reader calls it, which holds still while
 *  the label's clock runs, and begins as the label does. */
export function LeaveButton({ label, onPress, title, name }: { label: string; onPress: () => void; title?: string; name?: string }): ReactElement {
  return <button type="button" style={S.leave} title={title ?? label} aria-label={name} onClick={onPress}>{label}</button>;
}

/** A strip along the top of the stage: what the call is doing at the left, and its own controls at the right. */
export function TopStrip({ left, right }: { left?: ReactNode; right?: ReactNode }): ReactElement {
  return <div style={S.top}><span style={S.topLeft}>{left}</span><span style={{ flex: 1 }} />{right}</div>;
}

/** A switch between a speaker view and a gallery. */
export function ViewSwitch({ view, onView }: { view: StageView; onView: (view: StageView) => void }): ReactElement {
  return (
    <button type="button" style={S.topControl} onClick={() => onView(view === "speaker" ? "gallery" : "speaker")} title="Switch the view">
      {view === "speaker" ? "Gallery view" : "Speaker view"}
    </button>
  );
}

/** A panel docked at the side of the stage: its title, what it holds, which scrolls, and what stays at its foot,
 *  a chat's composer. */
export function SidePanel({ title, onClose, footer, children }: {
  title: string;
  onClose: () => void;
  footer?: ReactNode;
  children: ReactNode;
}): ReactElement {
  return (
    <aside style={S.panel} aria-label={title}>
      <div style={S.panelHead}>
        <span style={S.panelTitle}>{title}</span>
        <button type="button" style={S.panelClose} onClick={onClose} title="Close" aria-label={`Close ${title}`}>×</button>
      </div>
      <div style={S.panelBody}>{children}</div>
      {footer && <div style={S.panelFoot}>{footer}</div>}
    </aside>
  );
}

/** The whole of a call: the top strip and the stage over the toolbar, with the panel beside them when it is open,
 *  and a status line a screen reader is told `announce` on, which nobody sees. */
export function CallFrame({ top, stage, toolbar, panel, announce = "" }: { top: ReactNode; stage: ReactNode; toolbar: ReactNode; panel?: ReactNode; announce?: string }): ReactElement {
  return (
    <section style={S.frame} aria-label="call">
      <style>{CALL_CSS}</style>
      <div role="status" style={S.spokenOnly}>{announce}</div>
      <div style={S.column}>
        {top}
        {stage}
        {toolbar}
      </div>
      {panel}
    </section>
  );
}

/** The call's own styles: a tile the keyboard has reached is ringed, dashed, so it is not taken for one speaking or
 *  one chosen. */
const CALL_CSS = `
  .call-tile:focus-visible { outline-color: ${THEME.text} !important; outline-style: dashed !important; }
`;

/** The panel's own register, the page's: rows, a quiet line, and a heading, for whatever the app puts in it. */
export const panelStyle = {
  row: { padding: "9px 10px", borderRadius: 8, background: GROUND, display: "flex", flexDirection: "column", gap: 4 } as CSSProperties,
  rowHead: { display: "flex", alignItems: "center", gap: 8, minWidth: 0 } as CSSProperties,
  name: { fontWeight: 600, color: FG, flex: "none" } as CSSProperties,
  quiet: { color: MUTED, fontSize: 12, margin: 0, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" } as CSSProperties,
  heading: { margin: "10px 2px 2px", font: `600 11px ${FONT}`, letterSpacing: ".06em", textTransform: "uppercase", color: MUTED } as CSSProperties,
  text: { margin: 0, color: FG, whiteSpace: "pre-wrap", overflowWrap: "anywhere" } as CSSProperties,
  button: { font: `600 11.5px ${FONT}`, color: FG, background: BG, border: `1px solid ${RULE}`, borderRadius: 6, padding: "3px 9px", cursor: "pointer", flex: "none" } as CSSProperties,
  avatar: (size: number): CSSProperties => ({ width: size, height: size, borderRadius: "50%", display: "grid", placeItems: "center", flex: "none", overflow: "hidden" }),
  lamp: { width: 7, height: 7, borderRadius: "50%", background: THEME.ring, flex: "none" } as CSSProperties,
} as const;

const S: Record<string, CSSProperties> = {
  frame: {
    flex: 1, minHeight: 0, display: "flex", background: THEME.stage, color: THEME.text, font: `13px/1.45 ${FONT}`,
  },
  column: { flex: 1, minWidth: 0, display: "flex", flexDirection: "column" },
  top: { display: "flex", alignItems: "center", gap: 10, padding: "8px 14px", minHeight: 40, flex: "none" },
  topLeft: { color: THEME.dim, fontSize: 12.5, display: "flex", alignItems: "center", gap: 8 },
  topControl: {
    font: `600 12px ${FONT}`, color: THEME.text, background: THEME.tile, border: 0, borderRadius: 6,
    padding: "5px 10px", cursor: "pointer",
  },
  stage: { flex: 1, minHeight: 0, display: "flex", flexDirection: "column", gap: GAP, padding: "0 14px 12px", position: "relative" },
  strip: { display: "flex", justifyContent: "center", gap: GAP, flex: "none", overflowX: "auto" },
  stripCell: { width: 168, flex: "none" },
  fit: { flex: 1, minHeight: 0, containerType: "size", display: "grid", placeItems: "center" },
  featured: { width: "min(100cqw, calc(100cqh * 16 / 9))" },
  gallery: { display: "grid", gap: GAP, justifyContent: "center", alignContent: "center" },
  tile: {
    position: "relative", aspectRatio: "16 / 9", width: "100%", background: THEME.tile, borderRadius: 10,
    overflow: "hidden", outlineWidth: 3, outlineStyle: "solid", outlineOffset: -3, transition: "outline-color .15s ease, box-shadow .15s ease",
  },
  speaking: { boxShadow: `0 0 0 3px ${THEME.glow}` },
  choosable: { cursor: "pointer" },
  video: { position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover", display: "block" },
  mirrored: { transform: "scaleX(-1)" },
  avatarBox: { position: "absolute", inset: 0, display: "grid", placeItems: "center" },
  avatarSmall: { transform: "scale(.55)" },
  nameTag: {
    position: "absolute", left: 8, bottom: 8, maxWidth: "calc(100% - 16px)", display: "flex", alignItems: "center", gap: 6,
    padding: "3px 8px", borderRadius: 6, background: THEME.label, color: THEME.text, fontSize: 12.5, whiteSpace: "nowrap", overflow: "hidden",
  },
  nameTagSmall: { left: 5, bottom: 5, padding: "2px 6px", fontSize: 11, gap: 4 },
  struck: { color: THEME.ring, display: "inline-flex", flex: "none" },
  name: { fontWeight: 600, flex: "none" },
  doing: { color: THEME.dim, display: "inline-flex", alignItems: "center", gap: 5, overflow: "hidden", textOverflow: "ellipsis" },
  lamp: { width: 6, height: 6, borderRadius: "50%", background: THEME.ring, flex: "none" },
  message: { display: "flex", flexDirection: "column", gap: 2 },
  messageHead: { display: "flex", alignItems: "baseline", gap: 8 },
  messageWho: { fontWeight: 600, color: FG },
  messageAt: { color: MUTED, fontSize: 11.5, fontVariantNumeric: "tabular-nums" },
  messageBody: { color: FG, fontSize: 13.5, lineHeight: 1.5, overflowWrap: "anywhere", display: "flex", flexDirection: "column", gap: 6 },
  messageSaying: { color: MUTED },
  toolbar: { display: "flex", alignItems: "center", gap: 8, padding: "6px 12px", background: THEME.bar, flex: "none" },
  toolbarSide: { flex: 1, display: "flex", alignItems: "center", gap: 4, minWidth: 0 },
  toolbarMiddle: { display: "flex", alignItems: "center", gap: 4, flex: "none" },
  barButton: {
    display: "inline-flex", flexDirection: "column", alignItems: "center", gap: 3, minWidth: 64, padding: "6px 8px",
    background: "transparent", color: THEME.text, border: 0, borderRadius: 8, cursor: "pointer", font: `500 11.5px ${FONT}`,
  },
  barButtonOn: { color: THEME.ring },
  barButtonOff: { opacity: 0.4, cursor: "default" },
  barIcon: { position: "relative", display: "inline-flex" },
  badge: {
    position: "absolute", top: -5, right: -12, minWidth: 15, height: 15, padding: "0 4px", borderRadius: 999,
    background: THEME.raised, color: THEME.text, font: `600 10px/15px ${FONT}`, textAlign: "center",
  },
  leave: {
    font: `600 12.5px ${FONT}`, color: THEME.text, background: THEME.ring, border: 0, borderRadius: 8,
    padding: "8px 14px", cursor: "pointer", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums",
  },
  panel: {
    width: 360, flex: "none", display: "flex", flexDirection: "column", minHeight: 0,
    background: BG, color: FG, borderLeft: `1px solid ${RULE}`,
  },
  panelHead: { display: "flex", alignItems: "center", gap: 8, padding: "12px 14px", flex: "none", borderBottom: `1px solid ${RULE}` },
  panelTitle: { flex: 1, textAlign: "center", font: `600 13.5px ${FONT}`, color: FG },
  panelClose: { font: `400 20px/1 ${FONT}`, color: MUTED, background: "transparent", border: 0, cursor: "pointer", padding: "0 4px" },
  panelBody: { flex: 1, minHeight: 0, overflowY: "auto", padding: "12px 14px", display: "flex", flexDirection: "column", gap: 12 },
  panelFoot: { flex: "none", borderTop: `1px solid ${RULE}`, padding: "10px 12px 12px" },
  /** Read by a screen reader, and seen by nobody. */
  spokenOnly: { position: "absolute", width: 1, height: 1, margin: -1, padding: 0, border: 0, overflow: "hidden", clipPath: "inset(50%)", whiteSpace: "nowrap" },
};
