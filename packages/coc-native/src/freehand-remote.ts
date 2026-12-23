/**
 * What Freehand tells outside ACP, asked of `coc-server`, the Rust front, for
 * this Node server (`COC_TURN_OWNER_ACP=server`, see `turn-owner.ts`):
 * {@link listRemoteFreehandModels} stands where `listFreehandModels`
 * (`acp-freehand.ts`) stands and {@link openRemoteFreehandJournal} where
 * `openFreehandJournal` does. The operations are `store/freehand/*` on the
 * internal channel (`rust/server/src/freehand.rs`).
 *
 * No fallback: when coc-server cannot be reached the call rejects, naming the
 * switch; nothing is read in Node.
 */

import type { AcpAgentLaunch } from './acp';
import {
    FREEHAND_MODELS_TIMEOUT_MS,
    type FreehandJournal,
    type FreehandJournalCompaction,
    type FreehandJournalUsage,
    type FreehandModel,
} from './acp-freehand';
import { AcpChannelError, remoteLaunch } from './acp-remote-turn';
import { internalChannel, type InternalChannelClient } from './internal-channel';

const AREA = 'freehand';
/** On top of coc-server's own limit on `freehand models`. */
const MODELS_GRACE_MS = 10_000;

/** `freehand models` in coc-server: rejects with why Freehand could not be asked, or with an {@link AcpChannelError}. */
export async function listRemoteFreehandModels(
    launch: AcpAgentLaunch,
    channel: () => InternalChannelClient = internalChannel,
): Promise<FreehandModel[]> {
    const answer = await call<{ models: FreehandModel[] } | { error: string }>(
        channel(), 'models', { ...remoteLaunch(launch) }, FREEHAND_MODELS_TIMEOUT_MS + MODELS_GRACE_MS,
    );
    if ('error' in answer) {throw new Error(answer.error);}
    return answer.models;
}

/** `sessionId`'s journal under `home`, read in coc-server; `undefined` for an id that cannot be a session folder. */
export async function openRemoteFreehandJournal(
    home: string,
    sessionId: string,
    channel: () => InternalChannelClient = internalChannel,
): Promise<FreehandJournal | undefined> {
    const client = channel();
    const start = await call<number | null>(client, 'journal_open', { home, sessionId });
    if (start === null) {return undefined;}
    const slice = { home, sessionId, start };
    return {
        usage: async tokenLimit => await call<FreehandJournalUsage | null>(client, 'usage', { ...slice, tokenLimit }) ?? undefined,
        compactions: () => call<FreehandJournalCompaction[]>(client, 'compactions', slice),
    };
}

async function call<T>(channel: InternalChannelClient, op: string, body: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    try {
        return await channel.call<T>(AREA, op, body, timeoutMs);
    } catch (error) {
        throw new AcpChannelError(error, `Freehand ${op}`);
    }
}
