/**
 * PR title and description for a sandbox repo, written by AI from what the
 * branch actually changed (commits, files, diff) and what the chat was asked
 * to do. Native (coc-native's `rust/core/src/sandboxes/pr_text.rs`) but for the
 * lookup itself, which goes through {@link invokeOneShotAI}.
 */

import { runSandboxOp } from '@plusplusoneplusplus/coc-native';
import type { SandboxRepo } from '@plusplusoneplusplus/coc-shared/coc';
import { invokeOneShotAI, type OneShotAIResult } from '../core/one-shot-ai';

export interface SandboxPrText {
    title: string;
    body?: string;
}

export type SandboxPrTextInvoke = (prompt: string) => Promise<OneShotAIResult>;

type Git = (args: string[], cwd: string) => Promise<string>;

/**
 * AI title and description for one repo's PR; never throws. On any failure
 * the title falls back to the newest commit's subject, then to the sandbox
 * title, and there is no body.
 */
export function writeSandboxPrText(
    git: Git,
    repo: SandboxRepo,
    options: { sandboxTitle: string; request?: string; invoke?: SandboxPrTextInvoke },
): Promise<SandboxPrText> {
    const { sandboxTitle, request } = options;
    const ai = options.invoke ?? (prompt => invokeOneShotAI(prompt, { workingDirectory: repo.path }));
    return runSandboxOp('pullRequests.writeText', { repo, sandboxTitle, request }, { git, ai });
}
