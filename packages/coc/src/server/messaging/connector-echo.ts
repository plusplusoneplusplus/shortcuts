import { decodeGraphHtmlEntities } from '@plusplusoneplusplus/coc-connector/teams';
import { formatTeamsOutbound } from './teams-outbound-format';

/** An inbound connector message that may be the echo of a post CoC sent itself. */
export interface ConnectorEcho {
    connector: 'whatsapp' | 'teams';
    chatKey: string;
    threadId?: string;
    text: string;
    accountKey?: string;
    isSelf?: boolean;
    workspaceId?: string;
    processId?: string;
}

export function echoText(text: string): string {
    return text.replace(/\s+/g, ' ').trim();
}

/** True when `text` is how the connector echoes back the chunk CoC sent. */
export function chunkEchoMatches(connector: ConnectorEcho['connector'], chunk: string, text: string): boolean {
    const incoming = echoText(text);
    const sent = connector === 'teams' ? formatTeamsOutbound(chunk, 'html') : chunk;
    if (incoming === echoText(sent)) return true;
    if (connector === 'whatsapp') return false;
    const plain = sent.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li)>/gi, '\n').replace(/<[^>]*>/g, '');
    const flat = sent.replace(/<[^>]*>/g, '');
    return [plain, flat, decodeGraphHtmlEntities(plain), decodeGraphHtmlEntities(flat)]
        .some(value => echoText(value) === incoming);
}
