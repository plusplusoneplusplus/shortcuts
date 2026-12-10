/**
 * ralphIterationSelect — the bridge from a Ralph panel tab to the main pane.
 *
 * The right panel's `coc://ralph/<sessionId>` page cannot reach the chat
 * list's selection state, so an iteration click is dispatched on `window` and
 * the `RepoChatTab` that owns the session's workspace selects the chat.
 */

export const RALPH_SELECT_ITERATION_EVENT = 'coc-ralph-select-iteration';

export interface RalphSelectIterationDetail {
    /** The workspace whose server runs the session (a member inside a repo group). */
    ownerWorkspaceId: string;
    sessionId: string;
    processId: string;
}

export function dispatchRalphIterationSelect(detail: RalphSelectIterationDetail): void {
    window.dispatchEvent(new CustomEvent<RalphSelectIterationDetail>(RALPH_SELECT_ITERATION_EVENT, { detail }));
}
