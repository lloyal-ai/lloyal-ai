import type { OcrReading } from "@lloyal-labs/rig";

/** One observation's OCR work, started when the detail frame arrives and awaited only if a turn needs it. */
export interface OcrCacheEntry {
  readonly promise: Promise<OcrReading | null>;
  readonly startedAt: number;
  settledAt?: number;
  reading?: OcrReading | null;
  error?: string;
}

export interface OcrJob {
  readonly digest: string;
  readonly entry: OcrCacheEntry;
  readonly resolve: (reading: OcrReading | null) => void;
  discarded: boolean;
  /** The current turn is waiting on this job: newer frames must not evict it. */
  pinned: boolean;
}

const SETTLED_LIMIT = 32;
const PENDING_LIMIT = 2;

/** Bounded per-session OCR cache and pending queue: settled results are evicted oldest-first and pending work is
 *  coalesced to the newest frames, with discarded waiters resolved instead of hanging. */
export class OcrCache {
  private readonly entries = new Map<string, OcrCacheEntry>();
  private readonly jobs = new Map<string, OcrJob>();

  constructor(
    private readonly onClear: () => void = () => {},
    private readonly onDiscard: (job: OcrJob) => void = () => {},
  ) {}

  has(digest: string): boolean {
    return this.entries.has(digest);
  }

  get(digest: string): OcrCacheEntry | undefined {
    return this.entries.get(digest);
  }

  /** Reserve one detail digest; returns null when it is already cached. */
  reserve(digest: string): OcrJob | null {
    if (this.entries.has(digest)) return null;
    let resolve!: (reading: OcrReading | null) => void;
    const promise = new Promise<OcrReading | null>((done) => { resolve = done; });
    const entry: OcrCacheEntry = { promise, startedAt: Date.now() };
    const job: OcrJob = { digest, entry, resolve, discarded: false, pinned: false };
    this.entries.set(digest, entry);
    this.jobs.set(digest, job);
    while (this.jobs.size > PENDING_LIMIT) {
      const oldest = [...this.jobs.values()].find((candidate) => !candidate.pinned);
      if (oldest === undefined || oldest.digest === digest) break;
      this.discard(oldest, "superseded");
    }
    return job;
  }

  /** The current turn's detail goes ahead of older pending work; the others resolve without waiting. */
  prioritize(digest: string): void {
    for (const job of [...this.jobs.values()]) {
      if (job.digest === digest) job.pinned = true;
      else this.discard(job, "superseded");
    }
  }

  complete(job: OcrJob, reading: OcrReading): void {
    if (this.entries.get(job.digest) !== job.entry) {
      job.resolve(null);
      return;
    }
    job.entry.settledAt = Date.now();
    job.entry.reading = reading;
    this.jobs.delete(job.digest);
    job.resolve(reading);
    this.evictSettled();
  }

  fail(job: OcrJob, message: string): void {
    if (this.entries.get(job.digest) !== job.entry) {
      job.resolve(null);
      return;
    }
    job.entry.settledAt = Date.now();
    job.entry.error = message;
    this.jobs.delete(job.digest);
    job.resolve(null);
    this.evictSettled();
  }

  /** Stop admitting and settle pending waiters; called when the call ends. */
  clear(): void {
    for (const job of [...this.jobs.values()]) this.discard(job, "call ended");
    this.entries.clear();
    this.onClear();
  }

  private discard(job: OcrJob, reason: string): void {
    if (job.discarded) return;
    job.discarded = true;
    this.jobs.delete(job.digest);
    if (this.entries.get(job.digest) === job.entry) this.entries.delete(job.digest);
    job.entry.error = reason;
    this.onDiscard(job);
    job.resolve(null);
  }

  private evictSettled(): void {
    for (const [digest, entry] of this.entries) {
      if (this.entries.size <= SETTLED_LIMIT) break;
      if (entry.settledAt !== undefined) this.entries.delete(digest);
    }
  }
}
