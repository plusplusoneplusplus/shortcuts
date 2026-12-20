/**
 * Splits assistant turns at steers, for ChatService messages.
 *
 * A message steered into a running turn is stored as its own user turn, but the
 * reply keeps writing into the same assistant turn, whose timeline carries a
 * `steering` marker where the message arrived. Shown turn by turn, everything the
 * assistant wrote after each steer sat in one message above the steered user
 * messages. Here the turn is cut at each marker whose user turn is in `turns`:
 * the reply's output before the marker, then the steered user turn, then the
 * output after it. A marker that landed mid-text moves to the end of that text
 * (`deferSteeringCuts`), so one answer is never split around a steer. Same projection as the dashboard's `projectSteeringSections`.
 */

import type { ConversationTurn, TimelineItem } from '@plusplusoneplusplus/forge';
import { deferSteeringCuts } from '@plusplusoneplusplus/coc-shared/coc';

export interface TurnSection {
    /** The turn as one message shows it: a section of an assistant turn, or a whole turn. */
    turn: ConversationTurn;
    /** The message id: `t<turnIndex>`, `t<turnIndex>.<n>` for the n-th section after a steer. */
    id: string;
    /** False for every section of a split turn but its last (which carries usage and questions). */
    last: boolean;
    /** A later section of a split turn: its start time comes from its own timeline only. */
    continued: boolean;
}

/** The message id of a turn (`t<turnIndex>`). */
export const turnMessageId = (turn: Pick<ConversationTurn, 'turnIndex'>) => `t${turn.turnIndex}`;

/** Tools that run a subagent: what it does while running belongs to the section it started in. */
const runsSubagent = (name: string) => name === 'task' || name === 'read_agent';

/** The steering ids of the user turns in `turns` that a reply in `turns` marks as steered into it. */
function claimedSteers(turns: readonly ConversationTurn[], steered: ReadonlyMap<string, ConversationTurn>): Set<string> {
    const claimed = new Set<string>();
    for (const turn of turns) {
        if (turn.role !== 'assistant') {continue;}
        for (const item of turn.timeline ?? []) {
            if (item.type === 'steering' && item.steeringId && steered.has(item.steeringId)) {claimed.add(item.steeringId);}
        }
    }
    return claimed;
}

const steeredUsers = (turns: readonly ConversationTurn[]) =>
    new Map(turns.filter(t => t.role === 'user' && t.optimisticId).map(t => [t.optimisticId!, t]));

/** True when `turns` holds a steered user turn whose reply is not in `turns` (it is on an older page). */
export function hasStrayedSteer(turns: readonly ConversationTurn[]): boolean {
    const steered = new Map([...steeredUsers(turns)].filter(([, t]) => t.steered));
    return claimedSteers(turns, steered).size < steered.size;
}

/** `turns` as messages show them, in order, with steered user turns moved to where they arrived. */
export function steerSections(turns: readonly ConversationTurn[]): TurnSection[] {
    const steered = steeredUsers(turns);
    const claimed = claimedSteers(turns, steered);
    const whole = (turn: ConversationTurn): TurnSection => ({ turn, id: turnMessageId(turn), last: true, continued: false });
    return turns.flatMap((turn): TurnSection[] => {
        if (turn.role === 'user') {return turn.optimisticId && claimed.has(turn.optimisticId) ? [] : [whole(turn)];}
        const timeline = turn.timeline ?? [];
        if (!timeline.some(i => i.type === 'steering' && i.steeringId && claimed.has(i.steeringId))) {return [whole(turn)];}

        const sections: TimelineItem[][] = [[]];
        const users: ConversationTurn[] = [];
        const seen = new Set<string>();
        // A tool call stays in the section it started in, finished rows included;
        // so does what a running subagent (task) writes.
        const toolSections = new Map<string, number>();
        const tasks: Array<{ id: string; section: number }> = [];
        // A steer that arrived mid-text shows after the text it interrupted.
        const items = deferSteeringCuts(turn.content && !timeline.some(i => i.type === 'content' && i.content)
            ? [...timeline, { type: 'content' as const, content: turn.content, timestamp: turn.timestamp }]
            : timeline);
        for (const item of items) {
            if (item.type === 'steering') {
                if (item.steeringId && claimed.has(item.steeringId) && !seen.has(item.steeringId)) {
                    seen.add(item.steeringId);
                    users.push(steered.get(item.steeringId)!);
                    sections.push([]);
                }
                continue;
            }
            let section = sections.length - 1;
            const tool = item.toolCall;
            if (tool) {
                section = toolSections.get(tool.id)
                    ?? (tool.parentToolCallId ? toolSections.get(tool.parentToolCallId) : undefined)
                    ?? tasks.at(-1)?.section ?? section;
                toolSections.set(tool.id, section);
                if (runsSubagent(tool.name)) {
                    if (item.type === 'tool-start') {tasks.push({ id: tool.id, section });}
                    else {
                        const at = tasks.findIndex(t => t.id === tool.id);
                        if (at !== -1) {tasks.splice(at, 1);}
                    }
                }
            } else if (item.type === 'content' && tasks.length) {
                section = tasks.at(-1)!.section;
            }
            sections[section].push(item);
        }

        // The last section that has output carries the turn's usage, questions and
        // end state; a streaming turn's last section is the one being written.
        let lastSection = sections.length - 1;
        if (!turn.streaming) {
            while (lastSection > 0 && !sections[lastSection].length) {lastSection--;}
        }
        const out: TurnSection[] = [];
        sections.forEach((items, section) => {
            if (section > 0) {out.push(whole(users[section - 1]));}
            const last = section === lastSection;
            if (!items.length && !(last && turn.streaming)) {return;}
            out.push({
                id: section === 0 ? turnMessageId(turn) : `${turnMessageId(turn)}.${section}`,
                last,
                continued: section > 0,
                turn: {
                    ...turn,
                    content: items.filter(i => i.type === 'content').map(i => i.content ?? '').join(''),
                    timeline: items,
                    toolCalls: turn.toolCalls?.filter(t => (toolSections.get(t.id) ?? lastSection) === section),
                    streaming: last && turn.streaming,
                    tokenUsage: last ? turn.tokenUsage : undefined,
                    interrupted: last && turn.interrupted,
                },
            });
        });
        return out;
    });
}
