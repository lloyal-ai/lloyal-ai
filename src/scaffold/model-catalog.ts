/**
 * A minimal, vendored copy of `@lloyal-labs/rig`'s model catalog — just the
 * fields the interactive `new` model picker needs (`id` / `role` / `label` /
 * `recommendedContext`), NOT the download URLs or digests (rig owns fetching +
 * verification; the CLI only offers the choice).
 *
 * It is vendored, not imported, on purpose: the catalog is only exported from
 * `@lloyal-labs/rig/node`, whose barrel also pulls in `createReranker` (the
 * NATIVE `@lloyal-labs/lloyal.node`) + the Ability registry. `lloyal` is the
 * Apache-2.0, zero-native-dep CLI — `verify.ts` duplicates rig's verify surface
 * for exactly this reason. Keep these rows in sync with rig's `MODEL_CATALOG`
 * (packages/rig/src/models.ts); adding a row here only widens the picker.
 */

/**
 * The services a harness can provide — every model beside the trunk llm, by the name that is also its block in
 * `harness.yml` (`model.reranker`) and its slot on disk. Mirrors `@lloyal-labs/rig`'s `SERVICES`
 * (packages/rig/src/services.ts; `test/platform-mirror.test.ts` holds the two equal), vendored for the same
 * reason the catalog is: a name an ability requires that is not here is not a service the platform provides.
 */
export const SERVICES = ['reranker', 'vision', 'embedding', 'transcription', 'transcription-turn-detection', 'speech', 'ocr'] as const;
export type Service = (typeof SERVICES)[number];

/** The model roles a harness provisions: the trunk llm, and every service. */
export type ModelRole = 'llm' | Service;

export const isService = (name: string): name is Service => (SERVICES as readonly string[]).includes(name);

/** What an empty block of a service takes when the platform derives its model: the one the catalog pairs with
 *  the llm, or the service's own default. */
export type Derivation = { from: 'llm' } | { from: 'default'; id: string };

/** The services whose block, naming no model, still selects one, and what it takes. So the remedy for a missing
 *  one is the empty block, `model.<service>: {}`, never a catalog id. Mirrors the rows of rig's provider table
 *  that carry a `derive` cell; `test/platform-mirror.test.ts` holds each to what its cell selects. */
export const DERIVED: Readonly<Record<'vision' | 'embedding', Derivation>> = {
  vision: { from: 'llm' },
  embedding: { from: 'default', id: 'embeddinggemma-2-q8' },
};

export const derivationOf = (name: Service): Derivation | undefined => DERIVED[name as keyof typeof DERIVED];

/** What an empty block takes, in the words a remedy says it with. */
export const emptyBlockTakes = (d: Derivation): string =>
  d.from === 'llm' ? 'the one paired with your model' : `${MODEL_CATALOG.find((m) => m.id === d.id)?.label ?? d.id}, the default`;

export interface CatalogModel {
  /** Stable id — what gets written into `harness.yml` `model.<role>.id`. */
  id: string;
  role: ModelRole;
  /** Human label for the picker row. */
  label: string;
  /** Suggested `context` (nCtx) — written alongside an `llm` choice. */
  recommendedContext?: number;
}

/** Mirrors `@lloyal-labs/rig`'s `MODEL_CATALOG`, minus urls/sha256/sizeBytes. */
export const MODEL_CATALOG: readonly CatalogModel[] = [
  {
    id: 'qwen3.5-4b',
    role: 'llm',
    label: 'Qwen3.5 4B · Q4_K_M · 2.6 GB',
    recommendedContext: 32768,
  },
  {
    id: 'qwen3.8-27b-q4',
    role: 'llm',
    label: 'Qwen3.8 27B · Q4_K_M · 16.5 GB',
    recommendedContext: 32768,
  },
  {
    id: 'qwen3.8-27b-iq1',
    role: 'llm',
    label: 'Qwen3.8 27B · UD-IQ1_S · 6.2 GB',
    recommendedContext: 32768,
  },
  {
    id: 'qwen3-reranker-0.6b-q8',
    role: 'reranker',
    label: 'Qwen3 Reranker 0.6B · Q8_0',
  },
  {
    id: 'qwen3-asr-0.6b-q8',
    role: 'transcription',
    label: 'Qwen3-ASR 0.6B · Q8_0',
  },
  {
    id: 'parakeet-tdt-0.6b-v2-int8',
    role: 'transcription',
    label: 'Parakeet TDT 0.6B v2 · int8',
  },
  {
    id: 'smart-turn-v3.2',
    role: 'transcription-turn-detection',
    label: 'Smart Turn v3.2 · CPU',
  },
  {
    id: 'pocket-tts-2026-10-int8',
    role: 'speech',
    label: 'Pocket TTS · October 2026 · int8',
  },
  {
    id: 'pp-ocrv6-small',
    role: 'ocr',
    label: 'PP-OCRv6 Small · ONNX',
  },
  {
    id: 'nomic-embed-text-v1.5-q4',
    role: 'embedding',
    label: 'nomic-embed-text v1.5 · Q4_K_M',
  },
  {
    id: 'embeddinggemma-2-q8',
    role: 'embedding',
    label: 'EmbeddingGemma 2 · Q8_0',
  },
];

/**
 * One short line under the model picker. Size is on each row; the Field above
 * already covers fetch + verification, so this says the one thing neither does.
 *
 * Keep it to a single clause a reader can take in without stopping. Anything
 * needing a "because" belongs in the docs, not at the moment of choosing.
 *
 * The 16 GB figure is measured, not guessed: the machine the `research`
 * template was verified end-to-end on (Apple M2, 16 GB) running `qwen3.5-4b`
 * plus the 0.6B reranker. No figure is offered for the 27B rows because none
 * has been measured — better silent than invented.
 */
export const MODEL_FOOTPRINT_HINT = '16 GB RAM runs the 4B. Larger models need more.';

/** The catalog entries for one role, in listing order. */
export function modelsForRole(role: ModelRole): readonly CatalogModel[] {
  return MODEL_CATALOG.filter((m) => m.role === role);
}
