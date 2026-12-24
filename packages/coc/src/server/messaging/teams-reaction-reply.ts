import {
    formatTeamsReactionNotice, Ic3ReactionClient, isTeamsSourceMessageId, type TeamsReactionNotice,
} from '@plusplusoneplusplus/coc-native';
import { sendTeamsIc3SourceReply, type TeamsIc3CommandSource } from './teams-ic3-own-command-reply';

/** Delivery only: this function neither verifies approval nor adds outcome reactions. */
export async function sendTeamsReactionReply(
    source: TeamsIc3CommandSource, notice: TeamsReactionNotice, signal: AbortSignal,
): Promise<void> {
    signal.throwIfAborted();
    await sendTeamsIc3SourceReply(source, [formatTeamsReactionNotice(notice)], signal);
}

/** Deliver the captured dispatcher result without inferring success from queue status. */
export async function sendTeamsReactionResult(
    source: TeamsIc3CommandSource & { messageId: string }, notice: TeamsReactionNotice, signal: AbortSignal,
): Promise<void> {
    signal.throwIfAborted();
    const html = formatTeamsReactionNotice(notice);
    const { messageId, chatId, region } = source;
    if (!isTeamsSourceMessageId(messageId)) {
        throw new Error('Invalid Teams reaction result target.');
    }
    const captured: TeamsIc3CommandSource = {
        account: { ...source.account }, chatId, region, verifyAccess: source.verifyAccess.bind(source),
        compliance: source.compliance,
    };
    const reaction = notice.result.outcome === 'done' ? 'checkmark' : 'crossmark';

    if (reaction === 'crossmark') {
        await sendTeamsIc3SourceReply(captured, [html], signal);
        signal.throwIfAborted();
    }
    await captured.verifyAccess(signal);
    signal.throwIfAborted();
    const client = new Ic3ReactionClient({
        region, expectedAccount: { tenantId: captured.account.tenantId, objectId: captured.account.userId },
    });
    try {
        await client.reactToSourceMessage(chatId, messageId, reaction, signal);
        signal.throwIfAborted();
    } finally { client.dispose(); }
}
