/**
 * Inline reply to selected text: the message sent into the chat is the
 * selection as a markdown blockquote, a blank line, then the reply.
 */

/** Max chars of the selection quoted into the reply (longer selections are cut). */
export const REPLY_QUOTE_MAX_CHARS = 2000;

/** Quote `text` as a markdown blockquote. Blank lines stay inside the quote. */
export function toBlockquote(text: string, maxChars: number = REPLY_QUOTE_MAX_CHARS): string {
    let body = text.replace(/\r\n?/g, '\n').trim();
    if (body.length > maxChars) body = `${body.slice(0, maxChars).trimEnd()}…`;
    return body.split('\n').map(line => (line.trim() ? `> ${line}` : '>')).join('\n');
}

/** The chat message for a reply to `quote`; empty when the reply is blank. */
export function formatQuotedReply(quote: string, reply: string): string {
    const trimmed = reply.trim();
    if (!trimmed) return '';
    const q = toBlockquote(quote);
    return q ? `${q}\n\n${trimmed}` : trimmed;
}
