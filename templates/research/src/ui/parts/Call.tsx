/**
 * A call: the control that starts one, and what a call that could not go on says.
 *
 * Call sits in the run bar. While a call is on it takes the canvas (`Meeting`), and ends from its own toolbar.
 * Every part reads the one listening the platform keeps for the view, so they agree without passing anything
 * between them.
 */
import { useEffect, useState, type CSSProperties, type ReactElement } from "react";
import { useListening } from "@lloyal-labs/ui";
import type { Listening } from "@lloyal-labs/ui";
import pcmWorkletUrl from "@lloyal-labs/ui/pcm-worklet?url&no-inline";
import { useEndedTone } from "../call-tones.js";
import { color, font, radius } from "../theme.js";

/** The view's call. */
export const useCall = (): Listening => useListening({ workletUrl: pcmWorkletUrl });

/** Whether a call is on: the microphone is open or opening. */
export const onCall = ({ phase }: Pick<Listening, "phase">): boolean => phase === "starting" || phase === "listening";

/** A span of time as a call's clock shows it: minutes and seconds. */
export const clock = (ms: number): string => `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;

/** How long something has been running, counted here from when `running` began to hold. */
export function useElapsed(running: boolean): number {
  const [span, setSpan] = useState({ since: 0, now: 0 });
  useEffect(() => {
    if (!running) return undefined;
    const since = Date.now();
    setSpan({ since, now: since });
    const tick = setInterval(() => setSpan({ since, now: Date.now() }), 1000);
    return () => clearInterval(tick);
  }, [running]);
  return running ? span.now - span.since : 0;
}

/** Call. Absent where the harness does not hear; off while the run holds the session (`selectBusy`); gone while a
 *  call is on, which ends from its own toolbar. */
export function CallControl({ busy }: { busy: boolean }): ReactElement | null {
  const call = useCall();
  const calling = onCall(call);
  // a call that ends says so with a short tone, however it ended.
  useEndedTone(calling);
  if (call.enabled === false || calling) return null;
  const off = !call.available || busy;
  return (
    <button
      type="button"
      style={{ ...S.call, ...(off ? S.off : null) }}
      disabled={off}
      title={busy ? "a call can start once the run settles" : "talk, and see what is heard"}
      onClick={call.start}
    >
      Call
    </button>
  );
}

/** Why the last call could not go on, until the next one starts. */
export function CallError(): ReactElement | null {
  const call = useCall();
  if (call.phase !== "error") return null;
  return <div style={S.error} role="alert">{call.error}</div>;
}

const S: Record<string, CSSProperties> = {
  call: {
    font: `600 12.5px ${font.ui}`, background: color.card, color: color.ink,
    border: `1px solid ${color.line}`, borderRadius: radius.control,
    padding: "6px 14px", cursor: "pointer", whiteSpace: "nowrap",
  },
  off: { opacity: 0.45, cursor: "default" },
  error: {
    margin: "-24px 26px 28px", padding: "12px 16px", background: color.card, border: `1px solid ${color.line}`,
    borderRadius: radius.card, font: `15px/1.5 ${font.ui}`, color: color.danger,
  },
};
