import { teamsCodeSpan, teamsOwnCommandPrompt, teamsOwnCommandRefusal } from '@plusplusoneplusplus/coc-native';
import type { TeamsIc3Account, TeamsIc3Chat, TeamsIc3Message, TeamsOwnCommandRefusal } from '@plusplusoneplusplus/coc-native';
import TurndownService from 'turndown';

export interface TeamsIc3OwnCommandContext {
    readonly account: TeamsIc3Account;
    /** Discovered direct/group/meeting chat, or the account's self stream. */
    readonly chat: TeamsIc3Chat;
}

export type TeamsIc3OwnCommandAdmission =
    | { readonly kind: 'command'; readonly prompt: string }
    | { readonly kind: 'ignored'; readonly reason: TeamsOwnCommandRefusal | 'not-command' };

const ignoredTags = new Set([
    'BLOCKQUOTE', 'QUOTE', 'SWIFT', 'ATTACHMENT', 'IMG', 'AT',
    'SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'TEMPLATE',
]);
const blockTags = new Set([
    'P', 'DIV', 'BR', 'HR', 'LI', 'UL', 'OL', 'TABLE', 'TR', 'TD', 'TH',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
]);

interface RichTextNode {
    nodeName: string;
    getAttribute(name: string): string | null;
}
function isRichTextNode(node: object): node is RichTextNode {
    return 'nodeName' in node && typeof node.nodeName === 'string'
        && 'getAttribute' in node && typeof node.getAttribute === 'function';
}

const richText = new TurndownService({ blankReplacement: () => '\n' });
richText.escape = text => text;
richText.addRule('literal-text', {
    filter: () => true,
    replacement: (content, node) => {
        if (!isRichTextNode(node)) throw new TypeError('Invalid Teams rich-text node.');
        const itemType = node.getAttribute('itemtype') ?? '';
        const classes = node.getAttribute('class') ?? '';
        if (ignoredTags.has(node.nodeName)
            || /(?:^|[/#])(?:reply|quote|forward(?:ed)?(?:message)?)$/i.test(itemType)
            || /(?:^|\s)(?:quote|quoted|forwarded|reply)(?:-message)?(?:\s|$)/i.test(classes)) {
            // Keep boundaries so ignored regions cannot splice a new command prefix.
            return '\n';
        }
        if (node.nodeName === 'BR') return '\n';
        if (node.nodeName === 'CODE') return teamsCodeSpan(content);
        if (node.nodeName === 'PRE') return `\n${teamsCodeSpan(content)}\n`;
        return blockTags.has(node.nodeName) ? `\n${content}\n` : content;
    },
});

/** Accept only an unedited own-user command outside quotes, code and attachments. */
export function admitTeamsIc3OwnCommand(
    { account, chat }: TeamsIc3OwnCommandContext,
    message: TeamsIc3Message,
): TeamsIc3OwnCommandAdmission {
    const refusal = teamsOwnCommandRefusal(account, chat, message);
    if (refusal) return { kind: 'ignored', reason: refusal };
    const prompt = teamsOwnCommandPrompt(message.untrustedHtml === undefined
        ? message.text : richText.turndown(message.untrustedHtml));
    return prompt === undefined ? { kind: 'ignored', reason: 'not-command' } : { kind: 'command', prompt };
}
