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
