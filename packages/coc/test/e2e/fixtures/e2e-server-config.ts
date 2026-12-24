/**
 * Admin config the E2E server boots with.
 *
 * Kept as a standalone constant with no heavy imports (no Playwright, no
 * compiled server bundle) so it can be both consumed by the Playwright
 * server-fixture and asserted by a plain vitest unit test.
 *
 * - `effortLevels.enabled` graduated to default-on, but it swaps the model
 *   picker + reasoning-effort controls in every composer for a single effort-tier
 *   selector. The AI-action dialogs (ai-actions.spec.ts) and the commit-chat lens
 *   composer (commit-chat-lens.spec.ts) assert the classic `*-model-picker-chip` /
 *   `compact-ai-settings-model-control`, which disappear in tier mode, and the
 *   enqueued tasks then carry a resolved tier model instead of the picker default.
 *   Pin it off so the suite exercises the model-picker UI it targets.
 * - `features.projectsShell` (New look: Projects) is on by default, but most
 *   specs drive the classic look's tabs and lists. Pin it off; specs for the new
 *   look turn it on themselves.
 */
export const E2E_SERVER_CONFIG_YAML = 'effortLevels:\n  enabled: false\nfeatures:\n  projectsShell: false\n';
