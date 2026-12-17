/**
 * The reader's edits to the lexicon, and the fact they produce.
 *
 * Two commands rather than one `set_lexicon`: an add and a remove name exactly what changed, so two edits
 * arriving in one session cannot clobber each other, and the store never writes a list the reader did not
 * make. Every change answers with the whole list — the view folds it, never a delta.
 *
 * @module
 */
import type { Operation } from 'effection';
import type { CommandGroup } from '@lloyal-labs/rig';
import type { LexiconCommand, LexiconEvent } from '../protocol.js';
import type { Lexicon } from '../user/lexicon.js';

export function lexiconCommands({ wire, lexicon }: {
  wire: { send(event: LexiconEvent | { type: 'ui:error'; message: string }): Operation<void> };
  lexicon: Lexicon;
}): CommandGroup<LexiconCommand> {
  const publish = function* (): Operation<void> {
    yield* wire.send({ type: 'lexicon:state', entries: [...lexicon.entries()] });
  };
  return {
    handlers: {
      *add_lexicon_term({ term, heardAs }) {
        if (typeof term !== 'string') return;
        if (heardAs !== undefined && (!Array.isArray(heardAs) || heardAs.some((word) => typeof word !== 'string'))) return;
        try { yield* lexicon.add(term, heardAs); } catch { yield* wire.send({ type: 'ui:error', message: 'Your words could not be saved; the file was left as it was.' }); return; }
        yield* publish();
      },
      *remove_lexicon_term({ term }) {
        if (typeof term !== 'string') return;
        try { yield* lexicon.remove(term); } catch { yield* wire.send({ type: 'ui:error', message: 'Your words could not be saved; the file was left as it was.' }); return; }
        yield* publish();
      },
    },
  };
}
