/** This app's meeting events, declared into the one trace vocabulary agents owns. */
export {};

declare module '@lloyal-labs/lloyal-agents' {
  interface TraceVocabulary {
    'meeting:opened': { stream: string; tools: string[]; sources: string[]; warm: boolean; sequences: number };
    'meeting:told': { stream: string; event: unknown };
    'meeting:voiceWarmed': { stream: string; ms?: number; error?: string };
    'meeting:poolOpened': { stream: string; ms: number };
    'meeting:pickedUp': { stream: string; how: 'greeting' | 'nothingSaid'; ms: number };
    'meeting:turnStarted': { stream: string; n: number; agentId: number; from: 'reader' | 'greeting' | 'work'; said: string; heard: string[] };
    'meeting:ocr': { stream: string; digest: string; cached: boolean; ms: number; totalMs?: number; chars?: number; error?: string };
    'meeting:visual': {
      n: number;
      requestId?: string;
      outcome: 'admitted' | 'refused' | 'empty';
      alreadyLive?: boolean;
      moved?: number;
      roots?: number;
      detailIds?: readonly string[];
      media?: readonly { key: string; spans: readonly { p0: number; p1: number }[] }[];
      note: string;
      observations: readonly {
        id: string;
        source: string;
        track: string;
        timeMs: number;
        endMs: number;
        timesMs: readonly number[];
        rootDigests: readonly string[];
        detailDigest: string;
      }[];
    };
    'meeting:clause': { stream: string; n: number; agentId: number; index: number; step: 'written' | 'kept' | 'asked' | 'sent'; text?: string; requestId?: string; startSample?: number; endSample?: number };
    'meeting:bargeIn': { stream: string; n: number; agentId: number; hearing: string; clausesKept: number };
    'meeting:turnEnded': { stream: string; n: number; agentId: number; outcome: 'fastForwarded' | 'dropped' | 'notKept'; why?: string; barged: boolean; clausesKept: number };
    'meeting:waiting': { stream: string; for: 'reader'; tasks: number[] };
    'meeting:woke': { stream: string; by: 'heard' | 'found' | 'over' | 'change'; task?: number; requestId?: string };
    'meeting:prewarm': { stream: string; requestId: string; trigger: unknown; outcome: 'admitted' | 'refused' | 'empty'; alreadyLive?: boolean; moved?: number; note: string; ms?: number; noteMs?: number; admitMs?: number };
    'meeting:task': { stream: string; task?: number; step: 'delegated' | 'notDelegated' | 'noRoom' | 'updated' | 'handingIn' | 'cancelled' | 'worked'; words?: string; agentId?: number; source?: string | null; sequences?: number; error?: string; change?: string; ms?: number; cancelled?: boolean; failed?: string | null; toolCalls?: number; findings?: string };
    'meeting:policyFailed': { stream: string; agentId: number; error: string };
    'meeting:closed': { stream: string; agents: number; failure: string | null; totalTokens: number };
    'meeting:ended': { stream: string };
    'meeting:left': { stream: string; running: string | null };
    'meeting:failed': { stream: string; error: string };
  }
}
