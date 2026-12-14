/**
 * Default delivery for a cross-chat follow-up (`send_message` with a thread,
 * from an agent tool or /mcp) when the caller names none.
 *
 * Steer by default: the message joins the target's running turn, or starts a
 * turn when the target is idle. Providers that cannot steer (Codex, OpenCode,
 * ACP) queue it after the running turn instead. A follow-up that changes a
 * per-turn setting (mode, model, effort) queues, because a steer into a
 * running turn cannot apply those settings.
 */
export function defaultFollowUpDelivery(turnSettings: { mode?: unknown; model?: unknown; effort?: unknown }): 'queue' | 'steer' {
    return turnSettings.mode !== undefined || turnSettings.model !== undefined || turnSettings.effort !== undefined ? 'queue' : 'steer';
}
