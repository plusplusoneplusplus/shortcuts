/**
 * Where a steered message shows inside the reply it was steered into.
 *
 * A steering marker is stored where the message arrived, which is often in the
 * middle of text the model is still streaming: mid-sentence, even inside a
 * markdown link. The model cannot answer the steer in the text it is already
 * writing, so cutting the reply there splits one answer around the steered
 * message (and breaks markdown spanning the cut). This moves each marker that
 * landed mid-text forward to the end of that text: the next tool call or other
 * event, the next paragraph break (where a new reply message starts), or the end
 * of the turn. A marker that already sits at such a boundary stays put.
 *
 * Used by the server's ChatService projection (`steerSections`). The dashboard
 * keeps a copy (`features/chat/conversation/steeringCuts.ts`) for
 * `projectSteeringSections`, so both cut replies the same way.
 */

/** The slice of a timeline item this reads. */
export interface SteeringCutItem {
    type: string;
    content?: string;
}

/** A blank line ends a paragraph: the cut goes after it and any whitespace that follows. */
const PARAGRAPH_BREAK = /\n[ \t]*\n\s*/g;
const FENCE = /^[ \t]{0,3}(```|~~~)/gm;

const fenceCount = (text: string) => text.match(FENCE)?.length ?? 0;

/** True when `text` (the reply so far) ends where a cut would not split anything. */
function atBoundary(text: string): boolean {
    return !text.trim() || (/\n[ \t]*\n\s*$/.test(text) && fenceCount(text) % 2 === 0);
}

/**
 * Where in `next` the first paragraph break outside a code fence ends, given the
 * reply text before it, or -1 when `next` has none.
 */
function paragraphCut(before: string, next: string): number {
    // A break can straddle the seam ("...\n" + "\n..."), so look back a little.
    const tail = before.slice(-8);
    const joined = tail + next;
    PARAGRAPH_BREAK.lastIndex = 0;
    for (let match = PARAGRAPH_BREAK.exec(joined); match; match = PARAGRAPH_BREAK.exec(joined)) {
        const end = match.index + match[0].length;
        if (end <= tail.length) {continue;}
        const cut = end - tail.length;
        if (fenceCount(before + next.slice(0, cut)) % 2 === 0) {return cut;}
    }
    return -1;
}

/**
 * `timeline` with each mid-text steering marker moved to the end of the text it
 * interrupted, splitting a content item at a paragraph break when that is where
 * the text ends. Content and events keep their order; nothing is dropped.
 */
export function deferSteeringCuts<T extends SteeringCutItem>(timeline: readonly T[]): T[] {
    if (!timeline.some(item => item.type === 'steering')) {return [...timeline];}
    const out: T[] = [];
    let pending: T[] = [];
    let text = '';
    let lastWasContent = false;
    const flush = () => {
        out.push(...pending);
        pending = [];
    };
    for (const item of timeline) {
        if (item.type === 'steering') {
            if (!pending.length && (!lastWasContent || atBoundary(text))) {out.push(item);}
            else {pending.push(item);}
            continue;
        }
        if (item.type !== 'content') {
            flush();
            out.push(item);
            lastWasContent = false;
            continue;
        }
        const content = item.content ?? '';
        if (pending.length) {
            const cut = paragraphCut(text, content);
            if (cut !== -1) {
                if (cut > 0) {out.push({ ...item, content: content.slice(0, cut) });}
                flush();
                if (cut < content.length) {out.push({ ...item, content: content.slice(cut) });}
                text += content;
                lastWasContent = true;
                continue;
            }
        }
        out.push(item);
        text += content;
        lastWasContent = true;
    }
    flush();
    return out;
}
