import { describe, it, expect } from 'vitest';
import { detectCommitsByToolCallId, detectCommitsInToolGroup, type DetectedCommit } from '../../src/react/features/chat/conversation/commitDetection';

function makeShellCall(id: string, command: string, result: string, status = 'completed') {
    return { id, toolName: 'powershell', args: { command }, result, status };
}

describe('detectCommitsInToolGroup', () => {
    describe('standard git commit output', () => {
        it('detects a simple commit', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit -m "Fix bug"', [
                    '[main a1b2c3d] Fix bug',
                    ' 3 files changed, 42 insertions(+), 17 deletions(-)',
                ].join('\n')),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0]).toEqual<DetectedCommit>({
                shortHash: 'a1b2c3d',
                subject: 'Fix bug',
                branch: 'main',
                filesChanged: 3,
                insertions: 42,
                deletions: 17,
                toolCallId: 't1',
                isFixup: false,
                isAmend: false,
            });
        });

        it('detects a root commit', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit -m "Initial commit"', [
                    '[main (root-commit) abc1234] Initial commit',
                    ' 1 file changed, 10 insertions(+)',
                ].join('\n')),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0].shortHash).toBe('abc1234');
            expect(commits[0].subject).toBe('Initial commit');
            expect(commits[0].branch).toBe('main');
            expect(commits[0].filesChanged).toBe(1);
            expect(commits[0].insertions).toBe(10);
            expect(commits[0].deletions).toBeUndefined();
        });

        it('detects commit with only deletions in diffstat', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit -m "Remove dead code"', [
                    '[main f1e2d3c] Remove dead code',
                    ' 2 files changed, 5 deletions(-)',
                ].join('\n')),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0].filesChanged).toBe(2);
            expect(commits[0].insertions).toBeUndefined();
            expect(commits[0].deletions).toBe(5);
        });

        it('detects commit without diffstat', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit -m "Empty commit" --allow-empty', [
                    '[main 1234abc] Empty commit',
                ].join('\n')),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0].shortHash).toBe('1234abc');
            expect(commits[0].filesChanged).toBeUndefined();
            expect(commits[0].insertions).toBeUndefined();
            expect(commits[0].deletions).toBeUndefined();
        });

        it('detects commit on feature branch', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit -m "Add feature"', [
                    '[feature/cool-stuff abcdef1] Add feature',
                    ' 1 file changed, 5 insertions(+), 2 deletions(-)',
                ].join('\n')),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0].branch).toBe('feature/cool-stuff');
        });
    });

    describe('multiple commits in one group', () => {
        it('detects commits from separate tool calls', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit -m "First"', '[main abc1111] First\n 1 file changed, 1 insertion(+)'),
                makeShellCall('t2', 'git commit -m "Second"', '[main abc2222] Second\n 2 files changed, 3 insertions(+)'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(2);
            expect(commits[0].shortHash).toBe('abc1111');
            expect(commits[0].toolCallId).toBe('t1');
            expect(commits[1].shortHash).toBe('abc2222');
            expect(commits[1].toolCallId).toBe('t2');
        });

        it('deduplicates by short hash', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit -m "First"', '[main abc1111] First'),
                makeShellCall('t2', 'git commit -m "Retry"', '[main abc1111] First'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
        });
    });

    describe('false positive prevention', () => {
        it('ignores git log output', () => {
            const toolCalls = [
                makeShellCall('t1', 'git log --oneline', [
                    'abc1234 Fix bug',
                    'def5678 Add feature',
                ].join('\n')),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(0);
        });

        it('ignores git show output', () => {
            const toolCalls = [
                makeShellCall('t1', 'git show abc1234', [
                    'commit abc1234567890',
                    '[main abc1234] Some message',
                ].join('\n')),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(0);
        });

        it('ignores git diff output', () => {
            const toolCalls = [
                makeShellCall('t1', 'git diff HEAD~1', 'diff --git a/file.txt b/file.txt'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(0);
        });

        it('ignores non-shell tool calls', () => {
            const toolCalls = [
                { id: 't1', toolName: 'view', args: { path: '/file.txt' }, result: '[main abc1234] Fake commit' },
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(0);
        });

        it('ignores non-git shell commands', () => {
            const toolCalls = [
                makeShellCall('t1', 'npm run build', 'Build succeeded\n[main abc1234] looks like a commit'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(0);
        });

        it('ignores git blame output', () => {
            const toolCalls = [
                makeShellCall('t1', 'git blame file.txt', 'abc1234 (Author 2024-01-01) line content'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(0);
        });
    });

    describe('merge and cherry-pick commits', () => {
        it('detects git merge commits', () => {
            const toolCalls = [
                makeShellCall('t1', 'git merge feature', [
                    'Merge made by the recursive strategy.',
                    '[main 1a2b3c4] Merge branch \'feature\'',
                    ' 5 files changed, 100 insertions(+), 20 deletions(-)',
                ].join('\n')),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0].shortHash).toBe('1a2b3c4');
            expect(commits[0].subject).toBe("Merge branch 'feature'");
        });

        it('detects git cherry-pick commits', () => {
            const toolCalls = [
                makeShellCall('t1', 'git cherry-pick abc1234', [
                    '[main def5678] Cherry-picked commit',
                    ' 1 file changed, 2 insertions(+)',
                ].join('\n')),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0].shortHash).toBe('def5678');
        });

        it('detects git revert commits', () => {
            const toolCalls = [
                makeShellCall('t1', 'git revert abc1234', [
                    '[main aaa1111] Revert "Some change"',
                    ' 1 file changed, 3 deletions(-)',
                ].join('\n')),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0].shortHash).toBe('aaa1111');
        });
    });

    describe('edge cases', () => {
        it('returns empty array for empty input', () => {
            expect(detectCommitsInToolGroup([])).toEqual([]);
        });

        it('returns empty array when no results', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit -m "test"', ''),
            ];

            expect(detectCommitsInToolGroup(toolCalls)).toEqual([]);
        });

        it('handles tool calls with no result', () => {
            const toolCalls = [
                { id: 't1', toolName: 'powershell', args: { command: 'git commit -m "test"' }, result: undefined },
            ];

            expect(detectCommitsInToolGroup(toolCalls as any)).toEqual([]);
        });

        it('handles Windows-style line endings', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit -m "Fix"', '[main abc1234] Fix\r\n 1 file changed, 1 insertion(+)\r\n'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0].shortHash).toBe('abc1234');
            expect(commits[0].filesChanged).toBe(1);
        });

        it('handles commit output with extra noise before/after', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit -m "Fix"', [
                    'warning: LF will be replaced by CRLF',
                    '[main abc1234] Fix',
                    ' 1 file changed, 1 insertion(+)',
                    '',
                ].join('\n')),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
        });

        it('accepts shell as tool name', () => {
            const toolCalls = [
                { id: 't1', toolName: 'shell', args: { command: 'git commit -m "Fix"' }, result: '[main abc1234] Fix', status: 'completed' },
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
        });

        it('accepts bash as tool name (Linux/macOS regression)', () => {
            // On Linux/macOS the Copilot agent uses the "bash" tool name, not "shell" or "powershell".
            // Regression: bash tool calls were previously excluded from commit detection.
            const toolCalls = [
                {
                    id: 't1',
                    toolName: 'bash',
                    args: { command: 'git add -A && git commit -m "feat: add thing"', description: 'Commit changes' },
                    result: '[main 2fe0d631] feat: add thing\n 7 files changed, 153 insertions(+), 4 deletions(-)',
                    status: 'completed',
                },
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0].shortHash).toBe('2fe0d631');
            expect(commits[0].subject).toBe('feat: add thing');
            expect(commits[0].branch).toBe('main');
            expect(commits[0].filesChanged).toBe(7);
            expect(commits[0].insertions).toBe(153);
            expect(commits[0].deletions).toBe(4);
            expect(commits[0].toolCallId).toBe('t1');
            expect(commits[0].isFixup).toBe(false);
        });

        it('detects compact oneline output emitted after a commit-creating bash command', () => {
            const toolCalls = [
                {
                    id: 't1',
                    toolName: 'bash',
                    args: {
                        command: [
                            'git add packages/coc/src/server/work-items/work-item-sync-conflict.ts',
                            'git commit --quiet -m "feat(work-items): shared typed per-field stale-save conflict (AC-02 server)"',
                            'git log --oneline -1',
                        ].join(' && '),
                        description: 'Commit source changes',
                    },
                    result: '33bd35b38 feat(work-items): shared typed per-field stale-save conflict (AC-02 server)',
                    status: 'completed',
                },
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0]).toEqual<DetectedCommit>({
                shortHash: '33bd35b38',
                subject: 'feat(work-items): shared typed per-field stale-save conflict (AC-02 server)',
                toolCallId: 't1',
                isFixup: false,
                isAmend: false,
            });
        });

        it('counts one commit when a quiet commit is followed by a longer git log', () => {
            const toolCalls = [
                makeShellCall('t1', 'git add -A && git commit -q -m "Add discard check" && git log --oneline -3', [
                    '405529651 Add discard check',
                    'd25f27eb0 Unified API: chat changes through UpdateChat (#1368)',
                    'be2dc3632 Wide SVG artifacts actually render fitted (#1371)',
                ].join('\n')),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits.map(c => c.shortHash)).toEqual(['405529651']);
        });

        it('does not read od or other hex-led output after a quiet commit as a second commit', () => {
            const toolCalls = [
                { id: 't3', toolName: 'bash', status: 'completed', args: { command: "printf 'sandbox test\\n' > SANDBOX_TEST.md && git add SANDBOX_TEST.md && git commit -q -m \"Add SANDBOX_TEST.md\" && git rev-parse HEAD && git show --stat --oneline HEAD && git status --short && git branch --show-current && od -c SANDBOX_TEST.md" },
                    result: [
                        '405529651f8976fb114df831ba3d56caaad639c3',
                        '405529651 Add SANDBOX_TEST.md',
                        ' SANDBOX_TEST.md | 1 +',
                        ' 1 file changed, 1 insertion(+)',
                        'coc/test-sandbox-discard-check-542b21e3',
                        '0000000   s   a   n   d   b   o   x       t   e   s   t  \\n',
                        '0000015',
                    ].join('\n') },
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits.map(c => c.shortHash)).toEqual(['405529651']);
            expect(commits[0].filesChanged).toBe(1);
        });

        it('ignores older commits a git log lists next to the commit output', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit -m "Add discard check" && git log --oneline -2', [
                    '[coc/test-1a2b3c4d 405529651] Add discard check',
                    ' 1 file changed, 1 insertion(+)',
                    '405529651 Add discard check',
                    'd25f27eb0 Unified API: chat changes through UpdateChat (#1368)',
                ].join('\n')),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits.map(c => c.shortHash)).toEqual(['405529651']);
        });

        it('detects git log verification after truncated commit output in the same SPA turn', () => {
            const fullHash = 'cbe266d8ca37fd1e350958b0701663b129e6be02';
            const toolCalls = [
                makeShellCall(
                    'commit',
                    'git add file.txt; git commit -m "Stabilize synthetic fixture tests"',
                    [
                        'Output too large to read at once (135.0 KB). Saved to: C:\\Users\\agent\\AppData\\Local\\Temp\\commit-output.txt',
                        'Preview (first 500 chars):',
                        'lots of unrelated build setup output',
                    ].join('\n'),
                ),
                makeShellCall(
                    'verify',
                    'git --no-pager status --short --branch; git --no-pager log -1 --format="%H%n%s"',
                    [
                        '## main...origin/main [ahead 2]',
                        fullHash,
                        'Stabilize synthetic fixture tests',
                        '<exited with exit code 0>',
                    ].join('\n'),
                ),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0]).toEqual<DetectedCommit>({
                shortHash: 'cbe266d8ca37',
                fullHash,
                subject: 'Stabilize synthetic fixture tests',
                toolCallId: 'verify',
                isFixup: false,
                isAmend: false,
            });
        });

        it('does not detect git log verification after a failed commit command', () => {
            const toolCalls = [
                makeShellCall(
                    'commit',
                    'git commit -m "Failed attempt"',
                    'nothing to commit, working tree clean\n<exited with exit code 1>',
                ),
                makeShellCall(
                    'verify',
                    'git --no-pager log -1 --format="%H%n%s"',
                    [
                        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                        'Previous commit from before the failed attempt',
                        '<exited with exit code 0>',
                    ].join('\n'),
                ),
            ];

            expect(detectCommitsInToolGroup(toolCalls)).toEqual([]);
        });

        it('keeps no-pager git log -1 read-only output ignored without prior commit context', () => {
            const toolCalls = [
                makeShellCall(
                    'verify',
                    'git --no-pager log -1 --format="%H%n%s"',
                    [
                        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                        'Existing commit',
                        '<exited with exit code 0>',
                    ].join('\n'),
                ),
            ];

            expect(detectCommitsInToolGroup(toolCalls)).toEqual([]);
        });

        it('maps correlated verification commits to the verification tool call for ungrouped SPA rendering', () => {
            const fullHash = 'cbe266d8ca37fd1e350958b0701663b129e6be02';
            const toolCalls = [
                makeShellCall(
                    'commit',
                    'git commit -m "Stabilize synthetic fixture tests"',
                    'Output too large to read at once (135.0 KB). Saved to: C:\\Users\\agent\\AppData\\Local\\Temp\\commit-output.txt',
                ),
                makeShellCall(
                    'verify',
                    'git --no-pager log -1 --format="%H%n%s"',
                    `${fullHash}\nStabilize synthetic fixture tests\n<exited with exit code 0>`,
                ),
            ];

            const byToolId = detectCommitsByToolCallId(toolCalls);
            expect(byToolId.get('commit')).toBeUndefined();
            expect(byToolId.get('verify')).toEqual<DetectedCommit[]>([
                {
                    shortHash: 'cbe266d8ca37',
                    fullHash,
                    subject: 'Stabilize synthetic fixture tests',
                    toolCallId: 'verify',
                    isFixup: false,
                    isAmend: false,
                },
            ]);
        });

        it('bash tool: ignores read-only git commands', () => {
            const toolCalls = [
                { id: 't1', toolName: 'bash', args: { command: 'git log --oneline' }, result: '[main abc1234] Some old commit', status: 'completed' },
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(0);
        });

        it('accepts "Bash" (capital B) tool name as used by Claude SDK', () => {
            // Claude SDK stores tool names with capital first letter (e.g. "Bash").
            // Regression: capitalized names were not matched against SHELL_TOOL_NAMES.
            const toolCalls = [
                {
                    id: 't1',
                    toolName: 'Bash',
                    args: { command: 'git commit -m "fix: register config field"' },
                    result: '[main 798c6902f] fix: register config field\n 2 files changed, 51 insertions(+), 42 deletions(-)',
                    status: 'completed',
                },
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0].shortHash).toBe('798c6902f');
            expect(commits[0].subject).toBe('fix: register config field');
            expect(commits[0].toolCallId).toBe('t1');
        });

        it('handles unknown command but matching git commit output', () => {
            // When args are missing, we should still try to detect
            const toolCalls = [
                { id: 't1', toolName: 'powershell', args: undefined, result: '[main abc1234] Fix', status: 'completed' },
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
        });

        it('handles args as a plain string', () => {
            const toolCalls = [
                { id: 't1', toolName: 'powershell', args: 'git commit -m "Fix"', result: '[main abc1234] Fix', status: 'completed' },
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
        });
    });

    describe('agent tool (task / general-purpose) results', () => {
        function makeAgentCall(id: string, toolName: string, result: string) {
            return { id, toolName, args: { prompt: 'do some work' }, result, status: 'completed' };
        }

        it('detects commit from task tool result with raw git output', () => {
            const toolCalls = [
                makeAgentCall('a1', 'task', [
                    'I committed the changes:',
                    '[main abc1234] feat: implement auth module',
                    ' 3 files changed, 42 insertions(+), 5 deletions(-)',
                ].join('\n')),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0]).toEqual<DetectedCommit>({
                shortHash: 'abc1234',
                subject: 'feat: implement auth module',
                branch: 'main',
                filesChanged: 3,
                insertions: 42,
                deletions: 5,
                toolCallId: 'a1',
                isFixup: false,
                isAmend: false,
            });
        });

        it('detects commit from general-purpose tool result', () => {
            const toolCalls = [
                makeAgentCall('a1', 'general-purpose', [
                    'Done. Created a commit:',
                    '[feature/x def5678] fix: resolve null pointer',
                    ' 1 file changed, 2 insertions(+), 1 deletion(-)',
                ].join('\n')),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0].shortHash).toBe('def5678');
            expect(commits[0].branch).toBe('feature/x');
        });

        it('returns 0 commits for prose-only agent result (documented limitation)', () => {
            const toolCalls = [
                makeAgentCall('a1', 'task', 'I committed the fix as `[CWS] abc1234`. All tests pass.'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(0);
        });

        it('does not false-positive on git-log-looking lines in agent result', () => {
            const toolCalls = [
                makeAgentCall('a1', 'task', [
                    'Here are the recent commits:',
                    'abc1234 Fix bug',
                    'def5678 Add feature',
                    'The codebase looks good.',
                ].join('\n')),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(0);
        });

        it('detects commits from task and shell in same group', () => {
            const toolCalls = [
                makeAgentCall('a1', 'task', '[main aaa1111] feat: from agent\n 1 file changed, 1 insertion(+)'),
                makeShellCall('s1', 'git commit -m "from shell"', '[main bbb2222] from shell\n 1 file changed, 1 insertion(+)'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(2);
            expect(commits[0].shortHash).toBe('aaa1111');
            expect(commits[0].toolCallId).toBe('a1');
            expect(commits[1].shortHash).toBe('bbb2222');
            expect(commits[1].toolCallId).toBe('s1');
        });

        it('deduplicates hash already seen from a shell call', () => {
            const toolCalls = [
                makeShellCall('s1', 'git commit -m "Fix"', '[main abc1234] Fix\n 1 file changed, 1 insertion(+)'),
                makeAgentCall('a1', 'task', 'Committed:\n[main abc1234] Fix\n 1 file changed, 1 insertion(+)'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0].toolCallId).toBe('s1');
        });

        it('ignores agent results with no commit-like output', () => {
            const toolCalls = [
                makeAgentCall('a1', 'task', 'All tests pass. No changes needed.'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(0);
        });
    });

    describe('amend command detection', () => {
        it('detects git commit --amend --no-edit', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit --amend --no-edit', '[main ccc3333] feat: add auth\n 1 file changed, 2 insertions(+)'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0].isAmend).toBe(true);
            expect(commits[0].isFixup).toBe(false);
        });

        it('detects an amend behind a git -C global option', () => {
            const toolCalls = [
                makeShellCall('t1', 'git -C /tmp/repo commit --amend -m "reworded"', '[main ddd4444] reworded'),
            ];

            expect(detectCommitsInToolGroup(toolCalls)[0].isAmend).toBe(true);
        });

        it('detects git commit -a --amend', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit -a --amend --no-edit', '[main eee5555] feat: add auth'),
            ];

            expect(detectCommitsInToolGroup(toolCalls)[0].isAmend).toBe(true);
        });

        it('detects an amend chained behind &&', () => {
            const toolCalls = [
                makeShellCall('t1', 'git add -A && git commit --amend --no-edit', '[main fff6666] feat: add auth'),
            ];

            expect(detectCommitsInToolGroup(toolCalls)[0].isAmend).toBe(true);
        });

        it('does not mark a plain commit chained before an unrelated command as an amend', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit -m "feat: add auth" && echo --amend', '[main 1112222] feat: add auth'),
            ];

            expect(detectCommitsInToolGroup(toolCalls)[0].isAmend).toBe(false);
        });

        it('ignores a failed amend command', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit --amend --no-edit', 'error: could not amend\n<exited with exit code 1>'),
            ];

            expect(detectCommitsInToolGroup(toolCalls)).toHaveLength(0);
        });
    });

    describe('amend replaces the commit it rewrote', () => {
        it('collapses commit-then-amend into one amended entry with the new hash', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit -m "feat: add auth"', '[main abc1111] feat: add auth\n 5 files changed, 42 insertions(+)'),
                makeShellCall('t2', 'git commit --amend -m "feat: add auth flow"', '[main abc2222] feat: add auth flow'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0].shortHash).toBe('abc2222');
            expect(commits[0].subject).toBe('feat: add auth flow');
            expect(commits[0].isAmend).toBe(true);
            expect(commits[0].replacedHash).toBe('abc1111');
        });

        it('collapses two consecutive amends into one entry with the final hash', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit -m "feat: add auth"', '[main abc1111] feat: add auth'),
                makeShellCall('t2', 'git commit --amend --no-edit', '[main abc2222] feat: add auth'),
                makeShellCall('t3', 'git commit --amend -m "feat: auth"', '[main abc3333] feat: auth'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0].shortHash).toBe('abc3333');
            expect(commits[0].isAmend).toBe(true);
            expect(commits[0].replacedHash).toBe('abc1111');
        });

        it('keeps an amend with no preceding commit as a standalone amended entry', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit --amend --no-edit', '[main abc2222] feat: add auth'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0].isAmend).toBe(true);
            expect(commits[0].replacedHash).toBeUndefined();
        });

        it('replaces only the most recent commit when several precede the amend', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit -m "feat: add auth"', '[main abc1111] feat: add auth'),
                makeShellCall('t2', 'git commit -m "docs: readme"', '[main abc2222] docs: readme'),
                makeShellCall('t3', 'git commit --amend -m "docs: update readme"', '[main abc3333] docs: update readme'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(2);
            expect(commits[0].shortHash).toBe('abc1111');
            expect(commits[0].isAmend).toBe(false);
            expect(commits[1].shortHash).toBe('abc3333');
            expect(commits[1].isAmend).toBe(true);
            expect(commits[1].replacedHash).toBe('abc2222');
        });

        it('does not link an amend to a preceding commit on a different branch', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit -m "feat: add auth"', '[main abc1111] feat: add auth'),
                makeShellCall('t2', 'git commit --amend --no-edit', '[feature abc2222] chore: tidy'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(2);
            expect(commits[1].isAmend).toBe(true);
            expect(commits[1].replacedHash).toBeUndefined();
        });
    });

    describe('fixup / squash / amend commit detection', () => {
        it('marks fixup! commits with isFixup = true', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit --fixup abc1234', '[main aaa1111] fixup! Add user authentication\n 1 file changed, 1 insertion(+)'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0].isFixup).toBe(true);
            expect(commits[0].subject).toBe('fixup! Add user authentication');
        });

        it('marks squash! commits with isFixup = true', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit --squash abc1234', '[main bbb2222] squash! Refactor parser\n 2 files changed, 5 insertions(+)'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0].isFixup).toBe(true);
        });

        it('marks amend! commits as amends, not fixups', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit --fixup=amend:abc1234', '[main ccc3333] amend! Improve error handling'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0].isAmend).toBe(true);
            expect(commits[0].isFixup).toBe(false);
        });

        it('regular commits have isFixup = false', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit -m "Normal commit"', '[main ddd4444] Normal commit'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0].isFixup).toBe(false);
        });

        it('mixed regular and fixup commits are correctly distinguished', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit -m "feat: add auth"', '[main abc1111] feat: add auth\n 5 files changed, 42 insertions(+)'),
                makeShellCall('t2', 'git commit --fixup abc1111', '[main abc2222] fixup! feat: add auth\n 1 file changed, 1 insertion(+)'),
                makeShellCall('t3', 'git commit -m "docs: readme"', '[main abc3333] docs: readme\n 1 file changed, 3 insertions(+)'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(3);
            expect(commits[0].isFixup).toBe(false);
            expect(commits[1].isFixup).toBe(true);
            expect(commits[2].isFixup).toBe(false);
        });

        it('keeps fixup! subjects as fixups, not amends', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit --fixup abc1234', '[main aaa1111] fixup! Add user authentication'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits[0].isFixup).toBe(true);
            expect(commits[0].isAmend).toBe(false);
        });

        it('subject starting with "fixup" but not "fixup! " is not treated as fixup', () => {
            const toolCalls = [
                makeShellCall('t1', 'git commit -m "fixup the broken test"', '[main eee5555] fixup the broken test'),
            ];

            const commits = detectCommitsInToolGroup(toolCalls);
            expect(commits).toHaveLength(1);
            expect(commits[0].isFixup).toBe(false);
        });
    });
});
