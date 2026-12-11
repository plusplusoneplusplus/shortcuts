/**
 * task-group-copy-info — pure builders for the "Copy run/session info"
 * context-menu actions on task-group rows in the chat list.
 */

import type { RalphSession } from './ralph-session-grouping';

export function buildRalphSessionCopyInfo(session: RalphSession, processIds: string[]): string {
    return [
        `Ralph session ${session.sessionId}`,
        `Phase: ${session.phase}`,
        `Iterations: ${session.iterations.length}`,
        `Updated: ${session.latestTimestamp ? new Date(session.latestTimestamp).toISOString() : 'unknown'}`,
        'Processes:',
        ...processIds.map(id => `  - ${id}`),
    ].join('\n');
}
