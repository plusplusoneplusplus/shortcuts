import { SANDBOX_CLOSED_MESSAGE } from '@plusplusoneplusplus/coc-shared/coc';
import { APIError } from '../errors';

/**
 * Before a message is queued or steered: bring the chat's sandbox back, or refuse
 * the send when it cannot come back, so nothing is queued against a missing folder.
 */
export async function prepareWorkspaceForSend(
    prepare: ((workspaceId: string | undefined) => Promise<unknown>) | undefined,
    workspaceId: string | undefined,
): Promise<void> {
    if (!prepare) {return;}
    try {
        await prepare(workspaceId);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message === SANDBOX_CLOSED_MESSAGE) {throw new APIError(410, message, 'SANDBOX_CLOSED');}
        const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 500;
        throw new APIError(status, `Could not restore this chat's sandbox: ${message}`, 'SANDBOX_RESTORE_FAILED');
    }
}
