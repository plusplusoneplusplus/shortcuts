import { teamsOwnCommandPrompt, teamsOwnCommandRefusal } from '@plusplusoneplusplus/coc-native';
import type { TeamsIc3Account, TeamsIc3Chat, TeamsIc3Message, TeamsOwnCommandRefusal } from '@plusplusoneplusplus/coc-native';

export interface TeamsIc3OwnCommandContext {
    readonly account: TeamsIc3Account;
    /** Discovered direct/group/meeting chat, or the account's self stream. */
    readonly chat: TeamsIc3Chat;
}

export type TeamsIc3OwnCommandAdmission =
    | { readonly kind: 'command'; readonly prompt: string }
    | { readonly kind: 'ignored'; readonly reason: TeamsOwnCommandRefusal | 'not-command' };

/** Accept only an unedited own-user command outside quotes, code and attachments. */
export function admitTeamsIc3OwnCommand(
    { account, chat }: TeamsIc3OwnCommandContext,
    message: TeamsIc3Message,
): TeamsIc3OwnCommandAdmission {
    const refusal = teamsOwnCommandRefusal(account, chat, message);
    if (refusal) return { kind: 'ignored', reason: refusal };
    const prompt = teamsOwnCommandPrompt(message.text, message.untrustedHtml);
    return prompt === undefined ? { kind: 'ignored', reason: 'not-command' } : { kind: 'command', prompt };
}
