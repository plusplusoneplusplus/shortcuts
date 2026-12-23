/**
 * AI commit-message generation for the dashboard "Commit…" dialog.
 *
 * One stateless lookup per request through {@link invokeOneShotAI}: no session,
 * no follow-up, no tools. coc-native writes the prompt (from the diff the
 * commit will actually take, staged-only or all) and cleans the answer.
 */

import { buildCommitMessagePrompt, cleanCommitMessage, type WorkingTreeCommitContext } from '@plusplusoneplusplus/coc-native';
import { invokeOneShotAI, type OneShotAIResult } from '../core/one-shot-ai';

export type CommitMessageInvoke = (prompt: string, model?: string) => Promise<OneShotAIResult>;

const defaultInvoke: CommitMessageInvoke = (prompt, model) => invokeOneShotAI(prompt, { model });

export type GenerateCommitMessageResult =
    | { success: true; message: string }
    | { success: false; error: string; unavailable: boolean };

export async function generateCommitMessage(
    repoRoot: string,
    context: WorkingTreeCommitContext,
    options: { model?: string; invoke?: CommitMessageInvoke } = {},
): Promise<GenerateCommitMessageResult> {
    const invoke = options.invoke ?? defaultInvoke;
    const result = await invoke(buildCommitMessagePrompt(repoRoot, context), options.model);
    if (!result.success) return { success: false, error: result.error, unavailable: result.unavailable };
    const message = cleanCommitMessage(result.response ?? '');
    if (!message) return { success: false, error: 'AI returned an empty commit message', unavailable: false };
    return { success: true, message };
}
