/** A due wake-up's message: a follow-up turn of its chat. */
import type { ProcessStore, TurnSource } from '@plusplusoneplusplus/forge';
import type { ChatMode } from '../tasks/task-types';
import { resolveFollowUpMode } from '../executors/follow-up-mode';
import type { WakeupEntry } from './wakeup-types';

/**
 * Minimal follow-up runner the wakeup timer invokes when it fires. Matches the
 * leading arguments of the queue bridge's `executeFollowUp`.
 */
export type WakeupExecuteFollowUp = (
    processId: string,
    message: string,
    attachments: undefined,
    mode: ChatMode,
    deliveryMode: undefined,
    images: undefined,
    selectedSkillNames: undefined,
    model: string | undefined,
    turnSource: TurnSource,
) => Promise<void>;

export interface WakeupMessageDeps {
    processStore: ProcessStore;
    executeFollowUp: WakeupExecuteFollowUp;
}

/** Run a wakeup's turn, with `note` before its prompt; ends with the turn. */
export async function sendWakeupMessage(deps: WakeupMessageDeps, wakeup: WakeupEntry, note?: string): Promise<void> {
    const mode = await resolveFollowUpMode(deps.processStore, wakeup.processId);
    await deps.executeFollowUp(
        wakeup.processId,
        note ? `${note}\n\n${wakeup.prompt}` : wakeup.prompt,
        undefined,
        mode,
        undefined,
        undefined,
        undefined,
        wakeup.model ?? undefined,
        { source: 'wakeup', wakeupId: wakeup.id },
    );
}
