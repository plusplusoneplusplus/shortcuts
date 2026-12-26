/**
 * @vitest-environment node
 *
 * Adapter audit: every consumer of `InitialChatComposerSubmission` must forward
 * `chatStyle` on to the enqueue payload it rebuilds.
 *
 * This is the failure mode the shared composer invites — a new compact chat
 * surface copies the six fields it remembers and quietly drops the seventh, so
 * the user picks a style and the chat runs without it. The test discovers the
 * consumer list from source rather than hardcoding it, so a NEW adapter added
 * later fails here instead of shipping a silent gap.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import { resolve, join } from 'path';

const REACT_ROOT = resolve(__dirname, '../../../../src/react');
const COMPOSER_PATH = join(REACT_ROOT, 'features/chat/NewChatArea.tsx');

function walk(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full, out);
        else if (/\.tsx?$/.test(entry)) out.push(full);
    }
    return out;
}

/** Files that reference the submission type but are not the composer itself. */
function findAdapters(): Array<{ path: string; source: string }> {
    return walk(REACT_ROOT)
        .filter(p => p !== COMPOSER_PATH)
        .map(path => ({ path, source: readFileSync(path, 'utf-8') }))
        .filter(f => f.source.includes('InitialChatComposerSubmission'));
}

describe('chat style — InitialChatComposerSubmission adapter audit', () => {
    const adapters = findAdapters();

    it('finds the known adapter surfaces (Notes, commit and PR reviews)', () => {
        const names = adapters.map(a => a.path.replace(REACT_ROOT, '')).sort();
        expect(names.length).toBeGreaterThanOrEqual(2);
        expect(names.some(n => n.includes('NoteChatPanel'))).toBe(true);
        expect(names.some(n => n.includes('ReviewChatPanel'))).toBe(true);
    });

    it.each([
        'features/git/commits/CommitChatPanel.tsx',
        'features/git/commits/PrChatPanel.tsx',
        'features/pull-requests/PullRequestChatPanel.tsx',
    ])('%s goes through ReviewChatPanel', (path) => {
        expect(readFileSync(join(REACT_ROOT, path), 'utf-8')).toContain('<ReviewChatPanel');
    });

    it.each(findAdapters().map(a => [a.path.replace(REACT_ROOT, ''), a.source] as const))(
        '%s forwards submission.chatStyle',
        (_name, source) => {
            expect(source).toContain('submission.chatStyle');
        },
    );
});
