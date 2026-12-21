/**
 * Providers deliver an assistant turn's text as separate blocks: one before a
 * tool call, another after it. Joined as-is they run together ("help.I'm"),
 * both in the saved reply and in previews built from it. Each later block
 * starts a new paragraph instead.
 */

/**
 * Return `next` as it should follow the text so far (`previous` is the last
 * block already emitted): prefixed with the newlines that make it a new
 * paragraph, unless either side is blank or the seam already has whitespace.
 */
export function separateTextBlock(previous: string | undefined, next: string): string {
    if (!previous || !previous.trim() || !next.trim()) return next;
    // Whitespace at the seam means the blocks were split on purpose.
    if (/^\s/.test(next)) return next;
    if (/\n[ \t]*$/.test(previous)) return /\n[ \t]*\n[ \t]*$/.test(previous) ? next : '\n' + next;
    if (/\s$/.test(previous)) return next;
    return '\n\n' + next;
}

export class TurnText {
    private readonly chunks: string[] = [];

    constructor(private readonly onChunk?: (chunk: string) => void) {}

    get lastChunk(): string | undefined {
        return this.chunks[this.chunks.length - 1];
    }

    get hasChunks(): boolean {
        return this.chunks.length > 0;
    }

    get response(): string {
        return this.chunks.join('');
    }

    append(text: string, newBlock = false): void {
        const chunk = newBlock ? separateTextBlock(this.lastChunk, text) : text;
        this.chunks.push(chunk);
        this.onChunk?.(chunk);
    }

    finish(): void {
        this.onChunk?.('');
    }
}
