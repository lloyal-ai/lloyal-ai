/** Attaching a file, wherever the app takes one: the composer, and a call's chat. One path in for the picker,
 *  the clipboard and a drop; the tray that shows each attachment as the host admitted it; and its removal, which
 *  stops whatever work is still running for it. */
import { useEffect, useRef, useState, type ClipboardEvent, type CSSProperties, type DragEvent, type ReactElement, type RefObject } from "react";
import { describeProgress, ingestVideo, ProgressRing, useAssets, useContentOrigin, useHarness, useVideoCapabilities, VideoCard, videoView } from "@lloyal-labs/ui";
import type { AttachedVideo, VideoProgress } from "@lloyal-labs/ui";
import { asAttachment, ingestMedia, isVideoContainer, representationUrl } from "@lloyal-labs/media";
import type { Attachment, Descriptor } from "@lloyal-labs/media";
import type { Command, WorkflowEvent } from "../../protocol.js";
import { resolveAsset } from "./Figures.js";
import { useLightbox } from "./Lightboxes.js";
import { untranscribedNotice } from "../presentation.js";
import { color, font, shadow } from "../theme.js";

/** A HINT for the file picker, not a gate — drag-and-drop and paste bypass it,
 *  and the host's ingress is the only thing that decides what is admitted.
 *  Enumerating types here would be a second copy of a question the bytes
 *  answer — and wrong in both directions (the ingress converts and admits
 *  webp, heic and tiff happily). */
const ATTACH_TYPES = "image/*,application/pdf,video/*";

/** An attachment is admitted the moment it is picked: the bytes cross HTTP
 *  once, the host normalizes an image or reads a document, and the tray shows
 *  the ADMITTED thing — an image's admitted pixels, a document's first page —
 *  rather than a local preview that may not be what the model gets. Submit
 *  then carries roots only, and a refused file says so before the question
 *  is even written. A removed attachment leaves an unreferenced blob behind,
 *  the same harmless orphan class the store's write order already accepts. */
export type Attached =
  | { id: number; name: string; status: "uploading"; progress?: VideoProgress; video?: boolean }
  | { id: number; name: string; status: "admitted"; root: Descriptor; kind: "image" | "document" | "video"; thumb: string | null; title: string | null;
      /** Soundtrack windows the host could not transcribe: the model will not hear them. */
      untranscribed?: AttachedVideo["untranscribed"] }
  | { id: number; name: string; status: "failed"; error: string; video?: boolean };

/** What attaching gives the place that takes files: what is attached and what went wrong, the ways in, and the
 *  ways to change it. */
export interface Attachments {
  items: Attached[];
  error: string;
  uploading: boolean;
  /** The hidden file input the attach button opens. */
  picker: RefObject<HTMLInputElement | null>;
  /** A file is being dragged over the place that takes it. */
  dragging: boolean;
  attach(files: ArrayLike<File> | null): void;
  remove(id: number): void;
  clear(): void;
  /** Attachments that went out with something refused come back, ahead of anything attached since. */
  restore(items: Attached[]): void;
  /** Say what is wrong with the attachments, until the next attach. */
  fail(error: string): void;
  onPaste(e: ClipboardEvent<HTMLTextAreaElement>): void;
  dropZone: {
    onDragOver(e: DragEvent<HTMLDivElement>): void;
    onDragLeave(e: DragEvent<HTMLDivElement>): void;
    onDrop(e: DragEvent<HTMLDivElement>): void;
  };
}

/** Attaching, for one place that takes files. Work still running for an attachment stops when it is removed or
 *  the place goes. */
export function useAttachments(): Attachments {
  const origin = useContentOrigin();
  const { bridge } = useHarness<WorkflowEvent, Command>();
  /** A video is decoded here and composed by the host, which says how it samples one. */
  const video = useVideoCapabilities();
  const [items, setItems] = useState<Attached[]>([]);
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const nextId = useRef(0);
  /** The work each attachment still has running, by id: stopped when it is removed or the place goes. */
  const inFlight = useRef(new Map<number, AbortController>());
  useEffect(() => () => inFlight.current.forEach((work) => work.abort()), []);

  /** A video: its original pushed, its frames and soundtrack sampled here, and the host composing them. */
  const attachVideo = async (file: File, onProgress: (p: VideoProgress) => void, signal: AbortSignal): Promise<AttachedVideo> => {
    if (origin === null) throw new Error("This build cannot accept attachments.");
    // Before the host has said how it samples a video, ingestVideo asks it.
    return ingestVideo({ origin, bridge, file, capabilities: video, onProgress, signal });
  };

  // No size check here: the host bounds an upload in size and in time, and a second opinion in the view
  // would only drift from the one that counts.
  /** Takes anything File-shaped so the picker, the clipboard and a drop feed ONE path
   *  — a second attach path is how they drift. */
  const attach = (files: ArrayLike<File> | null): void => {
    setError("");
    // Copy the list BEFORE resetting the picker: a FileList is live, and
    // clearing the input empties it.
    const chosen = Array.from(files ?? []);
    if (picker.current) picker.current.value = "";
    if (chosen.length === 0) return;
    if (origin === null) {
      setError("This build cannot accept attachments.");
      return;
    }
    for (const file of chosen) {
      const id = nextId.current++;
      const work = new AbortController();
      inFlight.current.set(id, work);
      setItems((prev) => [...prev, { id, name: file.name, status: "uploading" }]);
      const progress = (p: VideoProgress): void =>
        setItems((prev) => prev.map((a) => (a.id === id && a.status === "uploading" ? { ...a, progress: p } : a)));
      let isVideo = false;
      void (async () => {
        try {
          // The bytes decide, here as at the host: a video container is decoded on this page and composed
          // there; anything else crosses once and the host's ingress admits it.
          isVideo = isVideoContainer(new Uint8Array(await file.slice(0, 64).arrayBuffer()));
          if (isVideo) setItems((prev) => prev.map((a) => (a.id === id && a.status === "uploading" ? { ...a, video: isVideo } : a)));
          const { root, untranscribed } = isVideo
            ? await attachVideo(file, progress, work.signal)
            : { root: await ingestMedia(origin, new Uint8Array(await file.arrayBuffer()), { signal: work.signal }), untranscribed: [] };
          const asset = await resolveAsset(origin, root.digest);
          const cover = asset.kind === "document" ? asset.meta.pages.find((p) => p.page === 1)?.render : undefined;
          const thumb = asset.kind === "image"
            ? representationUrl(origin, root.digest)
            : asset.kind === "video"
              ? representationUrl(origin, root.digest, asset.meta.poster)
              : cover ? representationUrl(origin, cover.digest) : null;
          const title = asset.kind === "document" ? asset.meta.title : null;
          setItems((prev) => prev.map((a) => (a.id === id ? {
            id, name: file.name, status: "admitted", root, kind: asset.kind, thumb, title,
            ...(untranscribed.length > 0 ? { untranscribed } : {}),
          } : a)));
        } catch (err) {
          if (work.signal.aborted) return;   // removed while it worked: there is nothing left to say it failed on
          // The host's own message — 413 too large, 408 too slow, 400 not
          // admitted — beats anything invented here.
          const message = err instanceof Error ? err.message : "Upload failed.";
          setItems((prev) => prev.map((a) => (a.id === id ? { id, name: file.name, status: "failed", error: message, video: isVideo } : a)));
        } finally {
          inFlight.current.delete(id);
        }
      })();
    }
  };

  /** Removing an attachment stops the work still running for it: its upload, its sampling, the host's transcription. */
  const remove = (id: number): void => {
    inFlight.current.get(id)?.abort();
    setItems((prev) => prev.filter((p) => p.id !== id));
  };

  /** Paste is the shortest road from a screenshot to a question. The clipboard
   *  hands over the same File objects the picker does, so it feeds `attach`
   *  rather than growing a second path. Only image, video and PDF items are
   *  taken, and the default is prevented only when one was — otherwise a paste
   *  carrying text would silently lose it. */
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>): void => {
    const files = Array.from(e.clipboardData?.items ?? [])
      .filter((i) => i.kind === "file" && (i.type.startsWith("image/") || i.type.startsWith("video/") || i.type === "application/pdf"))
      .map((i) => i.getAsFile())
      .filter((f): f is File => f !== null);
    if (files.length === 0) return;
    e.preventDefault();
    attach(files);
  };

  /** Drop is the third road in, and it feeds the same `attach`. Only a file
   *  drag lights the place up — dragging selected text must not look like
   *  it will attach something. */
  const dragged = (e: DragEvent<HTMLDivElement>): boolean => e.dataTransfer.types.includes("Files");

  // A file dropped anywhere else would navigate the window to it — a blank app
  // on desktop, the file itself in a browser. Swallowing both events app-wide
  // makes a stray drop do nothing, and `dragover` is also what MAKES the
  // place a valid drop target.
  useEffect(() => {
    const swallow = (e: Event): void => e.preventDefault();
    window.addEventListener("dragover", swallow);
    window.addEventListener("drop", swallow);
    return () => {
      window.removeEventListener("dragover", swallow);
      window.removeEventListener("drop", swallow);
    };
  }, []);

  return {
    items, error, dragging, picker,
    uploading: items.some((a) => a.status === "uploading"),
    attach, remove, onPaste,
    clear: () => { setItems([]); setError(""); },
    restore: (back) => setItems((tray) => [...back, ...tray]),
    fail: setError,
    dropZone: {
      onDragOver: (e) => { if (dragged(e)) { e.preventDefault(); setDragging(true); } },
      // Dragging over a CHILD fires dragleave on the parent; only a leave that
      // actually exits the place should drop the highlight.
      onDragLeave: (e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); },
      onDrop: (e) => {
        if (!dragged(e)) return;
        e.preventDefault();
        setDragging(false);
        attach(e.dataTransfer.files);
      },
    },
  };
}

/** The attach control: a paperclip that opens the file picker. */
export function AttachButton({ attachments, style }: { attachments: Attachments; style?: CSSProperties }): ReactElement {
  return (
    <>
      <input
        ref={attachments.picker}
        type="file"
        accept={ATTACH_TYPES}
        multiple
        style={{ display: "none" }}
        onChange={(e) => attachments.attach(e.target.files)}
      />
      <button
        type="button"
        className="cmp-icon" style={{ ...iconButton, ...style }}
        title="Attach an image, PDF or video"
        aria-label="Attach an image, PDF or video"
        onClick={() => attachments.picker.current?.click()}
      >
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M21.44 11.05l-8.49 8.49a5 5 0 01-7.07-7.07l8.49-8.49a3 3 0 014.24 4.24l-8.49 8.49a1 1 0 01-1.41-1.41l7.78-7.78" />
        </svg>
      </button>
    </>
  );
}

/** What is attached, as the host admitted it, each removable; and why something could not be. */
export function AttachmentTray({ attachments }: { attachments: Attachments }): ReactElement | null {
  const { items, error, remove } = attachments;
  if (items.length === 0 && !error) return null;
  return (
    <div style={S.tray}>
      {items.map((img) => (
        <span key={img.id} style={isVideoChip(img) && img.status !== "failed" ? S.videoChip : S.thumb} title={img.status === "admitted" && img.title ? img.title : img.name}>
          {isVideoChip(img) && img.status !== "failed"
            ? <VideoChip img={img} />
            : img.status === "admitted" && img.thumb
            ? <img src={img.thumb} alt={img.title ?? img.name} style={S.thumbImg} />
            : img.status === "failed"
              ? (
                // The name may be cut short; why it failed never is, so a failed attachment never looks gone.
                <span style={S.failedChip}>
                  {img.video ? <FilmGlyph /> : <DocGlyph />}
                  <span style={S.failedText}>
                    <span style={S.failedName}>{img.name}</span>
                    <span style={S.failedReason}>{img.error}</span>
                  </span>
                </span>
              )
              : <span style={{ ...S.docChip, ...(img.status === "uploading" ? S.admitting : {}) }}><DocGlyph />{img.name}{img.status === "uploading" ? " · admitting…" : ""}</span>}
          <button
            type="button"
            style={S.thumbX}
            aria-label={`Remove ${img.name}`}
            onClick={() => remove(img.id)}
          >
            ×
          </button>
        </span>
      ))}
      {items.flatMap((img) => {
        const notice = img.status === "admitted" ? untranscribedNotice(img.untranscribed ?? []) : null;
        return notice ? [<span key={`sound-${img.id}`} style={S.soundNotice}>{img.name}: {notice}</span>] : [];
      })}
      {error && <span style={S.imageError}>{error}</span>}
    </div>
  );
}

/** The roots of what was admitted: what a message carries over the socket, the bytes having crossed already. What
 *  the host's ingest answered is a claim about content, so each is read as a root by media's own reader. */
export const admittedRoots = (items: readonly Attached[]): Attachment[] =>
  items.flatMap((a) => {
    const root = a.status === "admitted" ? asAttachment(a.root) : null;
    return root ? [root] : [];
  });

/** A page with a folded corner — the document chip's glyph. */
export function DocGlyph(): ReactElement {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
    </svg>
  );
}

/** A video in the tray: a card while it attaches and once it has, never a strip of text. */
const isVideoChip = (img: Attached): boolean =>
  img.status === "admitted" ? img.kind === "video" : img.video === true;

/** While it attaches, the card says what it is doing on a line of its own, whatever the file is called; once
 *  attached, it is ui's video card, and a click plays the file as attached. */
function VideoChip({ img }: { img: Attached }): ReactElement {
  const origin = useContentOrigin();
  const digest = img.status === "admitted" ? img.root.digest : null;
  const asset = useAssets(digest ? [digest] : [])[digest ?? ""];
  const open = useLightbox();
  if (img.status === "admitted" && origin !== null && asset?.kind === "video" && digest) {
    const view = videoView(origin, digest, asset);
    return <VideoCard video={view} styles={TRAY_CARD} label={`Play ${img.name}`} onOpen={() => open({ video: view, label: img.name })} />;
  }
  // Before the first report, and once attached while the host is read back, the ring spins.
  const step = img.status === "uploading" && img.progress ? describeProgress(img.progress) : { fraction: null, text: "Starting" };
  return (
    <span style={S.videoPending}>
      <span style={S.videoName}>{img.name}</span>
      <ProgressRing fraction={step.fraction} label={`${img.name}: ${step.text}`} size={40} />
      <span style={S.videoProgress}>{step.text}</span>
    </span>
  );
}

/** A strip of film — a video's glyph in a chip that could not attach it. */
function FilmGlyph(): ReactElement {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M7 3v18M17 3v18M3 7.5h4M3 12h18M3 16.5h4M17 7.5h4M17 16.5h4" />
    </svg>
  );
}

/** A small control beside a field, a glyph and no label: attach, or cancel what the field is doing. */
export const iconButton: CSSProperties = {
  width: 30, height: 30, borderRadius: 8, border: 0, background: "none",
  color: color.dim, display: "grid", placeItems: "center", flex: "none",
  cursor: "pointer", padding: 0,
};

/** Where a file can be dropped, lit while one is over it. Outline, not border or padding: it must not move the
 *  place as a file passes over it. */
export const dropTarget: CSSProperties = { outline: `2px dashed ${color.ember}`, outlineOffset: 6, borderRadius: 11 };

const S: Record<string, CSSProperties> = {
  tray: {
    display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap",
    padding: "0 2px",
  },
  thumb: {
    position: "relative", display: "inline-flex", flex: "none",
    borderRadius: 8, border: `1px solid ${color.line}`, background: color.card,
    padding: 3, boxShadow: shadow.card,
  },
  thumbImg: {
    width: 40, height: 40, objectFit: "cover", borderRadius: 6, display: "block",
  },
  // A video in the tray: a card the size of a small shared-video thumbnail, attaching or attached.
  videoChip: { position: "relative", display: "inline-flex", flex: "none", borderRadius: 10, boxShadow: shadow.card },
  // Dark like the card it becomes, so attaching and attached are one object.
  videoPending: {
    width: 160, height: 90, boxSizing: "border-box", padding: "6px 8px", borderRadius: 10, background: "#1B1B1F", color: "#fff",
    display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "space-between",
  },
  videoName: {
    alignSelf: "stretch", font: `11px/1.3 ${font.ui}`, color: "rgba(255,255,255,.75)",
    overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
  },
  videoProgress: { font: `500 11px ${font.ui}`, color: "#fff", fontVariantNumeric: "tabular-nums" },
  thumbX: {
    position: "absolute", top: -6, right: -6, width: 18, height: 18,
    borderRadius: 9, border: `1px solid ${color.line}`, background: color.card,
    color: color.dim, font: `600 12px ${font.ui}`, lineHeight: 1,
    display: "grid", placeItems: "center", cursor: "pointer", padding: 0,
  },
  /** An attachment the host has not answered for yet. */
  admitting: { opacity: 0.6 },
  failedChip: {
    display: "inline-flex", alignItems: "center", gap: 6, maxWidth: 280, padding: "4px 10px 4px 8px",
    font: `12px/1.35 ${font.ui}`, color: color.danger,
  },
  failedText: { display: "flex", flexDirection: "column", minWidth: 0 },
  failedName: { color: color.ink, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  failedReason: { color: color.danger, whiteSpace: "normal", overflowWrap: "anywhere" },
  docChip: {
    display: "inline-flex", alignItems: "center", gap: 6, height: 40, padding: "0 10px 0 8px",
    font: `12px ${font.ui}`, color: color.ink, maxWidth: 240, overflow: "hidden",
    textOverflow: "ellipsis", whiteSpace: "nowrap",
  },
  imageError: { font: `12px ${font.ui}`, color: color.danger },
  soundNotice: { font: `12px ${font.ui}`, color: color.ink },
};

/** ui's video card at tray size, in this composer's register. */
const TRAY_CARD = {
  card: {
    position: "relative", display: "block", padding: 0, width: 160, aspectRatio: "16 / 9", overflow: "hidden", cursor: "pointer",
    border: `1px solid ${color.line}`, borderRadius: 10, background: "#111",
  },
} satisfies Record<string, CSSProperties>;
