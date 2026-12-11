import { describe, it, expect } from 'vitest';
import {
    scanTurnsForCreatedFiles,
    scanTurnsForPlanCanvas,
    scanTurnForArtifacts,
    scanTurnsForArtifacts,
    bareCocToolName,
    PINNED_EXTENSIONS,
} from '../../src/react/utils/conversationScan';
import type { ClientConversationTurn } from '../../src/react/types/dashboard';

// ============================================================================
// Helpers
// ============================================================================

function makeTurn(
    toolCalls: Array<{ toolName: string; args: Record<string, string>; status?: string }>,
    useTimeline = true
): ClientConversationTurn {
    const tc = toolCalls.map((t, i) => ({
        id: `tc${i}`,
        toolName: t.toolName,
        args: t.args,
        status: (t.status ?? 'completed') as 'pending' | 'running' | 'completed' | 'failed',
    }));

    if (useTimeline) {
        return {
            role: 'assistant',
            content: '',
            timeline: tc
                .filter(t => t.status === 'completed')
                .map(t => ({ type: 'tool-complete' as const, timestamp: '', toolCall: t })),
        };
    }

    // Historical turns: no timeline, only toolCalls
    return {
        role: 'assistant',
        content: '',
        timeline: [],
        toolCalls: tc,
    };
}

/**
 * Build a turn that mimics persisted data: tool-complete entries
 * have `name` instead of `toolName`, and args may be empty.
 */
function makePersistedTurn(
    toolCalls: Array<{
        id?: string;
        name: string;
        toolName?: string;
        args: Record<string, string>;
        result?: string;
    }>
): ClientConversationTurn {
    return {
        role: 'assistant',
        content: '',
        timeline: toolCalls.map((t, i) => ({
            type: 'tool-complete' as const,
            timestamp: '',
            toolCall: {
                id: t.id ?? `tc${i}`,
                toolName: t.toolName ?? '',
                name: t.name,
                args: t.args,
                result: t.result,
                status: 'completed' as const,
            } as any,
        })),
    };
}

/**
 * Build a turn that mimics live SSE data: tool-start has full info,
 * tool-complete has toolName='unknown' and args={}.
 */
function makeLiveSSETurn(
    toolCalls: Array<{
        id: string;
        toolName: string;
        args: Record<string, string>;
        result?: string;
    }>
): ClientConversationTurn {
    const timeline: ClientConversationTurn['timeline'] = [];
    for (const t of toolCalls) {
        // tool-start: has full toolName + parameters
        timeline.push({
            type: 'tool-start' as const,
            timestamp: '',
            toolCall: {
                id: t.id,
                toolName: t.toolName,
                args: t.args,
                status: 'running' as const,
            },
        });
        // tool-complete: toolName='unknown', args={}
        timeline.push({
            type: 'tool-complete' as const,
            timestamp: '',
            toolCall: {
                id: t.id,
                toolName: 'unknown',
                args: {},
                result: t.result,
                status: 'completed' as const,
            },
        });
    }
    return { role: 'assistant', content: '', timeline };
}

// ============================================================================
// scanTurnsForCreatedFiles
// ============================================================================

describe('scanTurnsForCreatedFiles', () => {
    it('returns empty for empty turns', () => {
        expect(scanTurnsForCreatedFiles([])).toEqual([]);
    });

    it('returns empty when no create tool calls', () => {
        const turns: ClientConversationTurn[] = [
            makeTurn([{ toolName: 'read_file', args: { path: '/some/file.md' } }]),
        ];
        expect(scanTurnsForCreatedFiles(turns)).toEqual([]);
    });

    it('detects a single create call via timeline', () => {
        const turns = [
            makeTurn([{ toolName: 'create', args: { path: '/tmp/plan.md' } }]),
        ];
        const results = scanTurnsForCreatedFiles(turns);
        expect(results).toHaveLength(1);
        expect(results[0].filePath).toBe('/tmp/plan.md');
        expect(results[0].turnIndex).toBe(0);
    });

    it('detects write_file tool name as well', () => {
        const turns = [
            makeTurn([{ toolName: 'write_file', args: { path: '/tmp/notes.txt' } }]),
        ];
        const results = scanTurnsForCreatedFiles(turns);
        expect(results).toHaveLength(1);
        expect(results[0].filePath).toBe('/tmp/notes.txt');
    });

    it('detects create_file tool name (Copilot CLI agent)', () => {
        const turns = [
            makeTurn([{ toolName: 'create_file', args: { path: '/home/user/.copilot/session-state/abc123/plan.md' } }]),
        ];
        const results = scanTurnsForCreatedFiles(turns);
        expect(results).toHaveLength(1);
        expect(results[0].filePath).toBe('/home/user/.copilot/session-state/abc123/plan.md');
    });

    it('filters out non-pinned extensions (.js, .png)', () => {
        const turns = [
            makeTurn([
                { toolName: 'create', args: { path: '/tmp/script.js' } },
                { toolName: 'create', args: { path: '/tmp/image.png' } },
                { toolName: 'create', args: { path: '/tmp/plan.md' } },
            ]),
        ];
        const results = scanTurnsForCreatedFiles(turns);
        expect(results).toHaveLength(1);
        expect(results[0].filePath).toBe('/tmp/plan.md');
    });

    it('deduplicates the same path created twice', () => {
        const turns = [
            makeTurn([{ toolName: 'create', args: { path: '/tmp/plan.md' } }]),
            makeTurn([{ toolName: 'create', args: { path: '/tmp/plan.md' } }]),
        ];
        const results = scanTurnsForCreatedFiles(turns);
        expect(results).toHaveLength(1);
        expect(results[0].turnIndex).toBe(0);
    });

    it('returns multiple distinct files in order', () => {
        const turns = [
            makeTurn([{ toolName: 'create', args: { path: '/tmp/spec.md' } }]),
            makeTurn([{ toolName: 'create', args: { path: '/tmp/plan.md' } }]),
        ];
        const results = scanTurnsForCreatedFiles(turns);
        expect(results).toHaveLength(2);
        expect(results[0].filePath).toBe('/tmp/spec.md');
        expect(results[1].filePath).toBe('/tmp/plan.md');
    });

    it('falls back to turn.toolCalls when timeline is empty (historical format)', () => {
        const turns = [
            makeTurn([{ toolName: 'create', args: { path: '/tmp/old.md' } }], false),
        ];
        const results = scanTurnsForCreatedFiles(turns);
        expect(results).toHaveLength(1);
        expect(results[0].filePath).toBe('/tmp/old.md');
    });

    it('ignores failed tool calls (tool-failed events not counted)', () => {
        const turn: ClientConversationTurn = {
            role: 'assistant',
            content: '',
            timeline: [
                {
                    type: 'tool-failed',
                    timestamp: '',
                    toolCall: {
                        id: 'tc0',
                        toolName: 'create',
                        args: { path: '/tmp/failed.md' },
                        status: 'failed',
                    },
                },
            ],
        };
        expect(scanTurnsForCreatedFiles([turn])).toEqual([]);
    });

    it('accepts filePath arg key in addition to path', () => {
        const turns = [
            makeTurn([{ toolName: 'create', args: { filePath: '/tmp/alt.yaml' } }]),
        ];
        const results = scanTurnsForCreatedFiles(turns);
        expect(results).toHaveLength(1);
        expect(results[0].filePath).toBe('/tmp/alt.yaml');
    });

    it('all PINNED_EXTENSIONS are accepted', () => {
        const turns = PINNED_EXTENSIONS.map(ext =>
            makeTurn([{ toolName: 'create', args: { path: `/tmp/file${ext}` } }])
        );
        const results = scanTurnsForCreatedFiles(turns);
        expect(results).toHaveLength(PINNED_EXTENSIONS.length);
    });

    it('returns correct turnIndex for each record', () => {
        const turns = [
            { role: 'user' as const, content: 'hello', timeline: [] },
            makeTurn([{ toolName: 'create', args: { path: '/tmp/a.md' } }]),
            makeTurn([{ toolName: 'create', args: { path: '/tmp/b.md' } }]),
        ];
        const results = scanTurnsForCreatedFiles(turns);
        expect(results[0].turnIndex).toBe(1);
        expect(results[1].turnIndex).toBe(2);
    });

    // ==================================================================
    // Bug fix: name vs toolName mismatch (persisted data)
    // ==================================================================

    describe('name fallback (persisted data shape)', () => {
        it('detects create when toolName is empty but name="create"', () => {
            const turns = [
                makePersistedTurn([{ name: 'create', toolName: '', args: { path: '/tmp/plan.md' } }]),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/plan.md');
        });

        it('detects create when toolName is undefined but name="create"', () => {
            const turn: ClientConversationTurn = {
                role: 'assistant',
                content: '',
                timeline: [{
                    type: 'tool-complete',
                    timestamp: '',
                    toolCall: {
                        id: 'tc0',
                        toolName: undefined as any,
                        name: 'create',
                        args: { path: '/tmp/spec.md' },
                        status: 'completed',
                    } as any,
                }],
            };
            const results = scanTurnsForCreatedFiles([turn]);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/spec.md');
        });

        it('detects write_file via name fallback', () => {
            const turns = [
                makePersistedTurn([{ name: 'write_file', args: { path: '/tmp/notes.txt' } }]),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
        });

        it('prefers toolName over name when both present', () => {
            const turns = [
                makePersistedTurn([{
                    name: 'read_file',
                    toolName: 'create',
                    args: { path: '/tmp/doc.md' },
                }]),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/doc.md');
        });
    });

    // ==================================================================
    // Bug fix: args resolution via tool-start entries
    // ==================================================================

    describe('tool-start args resolution (live SSE shape)', () => {
        it('resolves args from tool-start when tool-complete has empty args', () => {
            const turns = [
                makeLiveSSETurn([{
                    id: 'tc-abc',
                    toolName: 'create',
                    args: { path: '/tmp/plan.md' },
                }]),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/plan.md');
        });

        it('resolves toolName from tool-start when tool-complete has "unknown"', () => {
            const turns = [
                makeLiveSSETurn([{
                    id: 'tc-xyz',
                    toolName: 'create',
                    args: { path: '/tmp/design.yaml' },
                }]),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/design.yaml');
        });

        it('handles multiple tool calls in same turn via tool-start resolution', () => {
            const turns = [
                makeLiveSSETurn([
                    { id: 'tc1', toolName: 'create', args: { path: '/tmp/a.md' } },
                    { id: 'tc2', toolName: 'create', args: { path: '/tmp/b.json' } },
                ]),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(2);
            expect(results.map(r => r.filePath)).toEqual(['/tmp/a.md', '/tmp/b.json']);
        });

        it('ignores non-create tool-start entries', () => {
            const turn: ClientConversationTurn = {
                role: 'assistant',
                content: '',
                timeline: [
                    {
                        type: 'tool-start',
                        timestamp: '',
                        toolCall: { id: 'tc1', toolName: 'read_file', args: { path: '/tmp/read.md' }, status: 'running' as const },
                    },
                    {
                        type: 'tool-complete',
                        timestamp: '',
                        toolCall: { id: 'tc1', toolName: 'unknown', args: {}, status: 'completed' as const },
                    },
                ],
            };
            const results = scanTurnsForCreatedFiles([turn]);
            expect(results).toHaveLength(0);
        });
    });

    // ==================================================================
    // Bug fix: result string parsing as last resort
    // ==================================================================

    describe('result string parsing fallback', () => {
        it('extracts file path from "Created file ..." result text', () => {
            const turn: ClientConversationTurn = {
                role: 'assistant',
                content: '',
                timeline: [{
                    type: 'tool-complete',
                    timestamp: '',
                    toolCall: {
                        id: 'tc0',
                        toolName: 'create',
                        args: {},
                        result: 'Created file C:\\Users\\dev\\project\\plan.md with 7893 characters',
                        status: 'completed',
                    } as any,
                }],
            };
            const results = scanTurnsForCreatedFiles([turn]);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('C:\\Users\\dev\\project\\plan.md');
        });

        it('extracts Unix-style path from result text', () => {
            const turn: ClientConversationTurn = {
                role: 'assistant',
                content: '',
                timeline: [{
                    type: 'tool-complete',
                    timestamp: '',
                    toolCall: {
                        id: 'tc0',
                        toolName: 'create',
                        args: {},
                        result: 'Created file /home/user/project/notes.txt with 512 characters',
                        status: 'completed',
                    } as any,
                }],
            };
            const results = scanTurnsForCreatedFiles([turn]);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/home/user/project/notes.txt');
        });

        it('does not extract path from non-matching result text', () => {
            const turn: ClientConversationTurn = {
                role: 'assistant',
                content: '',
                timeline: [{
                    type: 'tool-complete',
                    timestamp: '',
                    toolCall: {
                        id: 'tc0',
                        toolName: 'create',
                        args: {},
                        result: 'File operation completed successfully',
                        status: 'completed',
                    } as any,
                }],
            };
            const results = scanTurnsForCreatedFiles([turn]);
            expect(results).toHaveLength(0);
        });

        it('prefers args.path over result parsing', () => {
            const turn: ClientConversationTurn = {
                role: 'assistant',
                content: '',
                timeline: [{
                    type: 'tool-complete',
                    timestamp: '',
                    toolCall: {
                        id: 'tc0',
                        toolName: 'create',
                        args: { path: '/primary/path.md' },
                        result: 'Created file /fallback/path.md with 100 characters',
                        status: 'completed',
                    } as any,
                }],
            };
            const results = scanTurnsForCreatedFiles([turn]);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/primary/path.md');
        });

        it('uses result parsing when persisted entry has name but empty args', () => {
            const turns = [
                makePersistedTurn([{
                    name: 'create',
                    args: {},
                    result: 'Created file /tmp/recovered.yaml with 200 characters',
                }]),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/recovered.yaml');
        });
    });

    // ==================================================================
    // apply_patch support
    // ==================================================================

    describe('apply_patch support', () => {
        /** Build a turn with an apply_patch tool-complete result. */
        function makeApplyPatchResultTurn(
            id: string,
            result: string
        ): ClientConversationTurn {
            return {
                role: 'assistant',
                content: '',
                timeline: [{
                    type: 'tool-complete' as const,
                    timestamp: '',
                    toolCall: {
                        id,
                        toolName: 'apply_patch',
                        args: {},
                        result,
                        status: 'completed' as const,
                    } as any,
                }],
            };
        }

        /** Build a turn with apply_patch tool-start (string args) + tool-complete. */
        function makeApplyPatchArgsTurn(
            id: string,
            patchArgs: string,
            result?: string
        ): ClientConversationTurn {
            return {
                role: 'assistant',
                content: '',
                timeline: [
                    {
                        type: 'tool-start' as const,
                        timestamp: '',
                        toolCall: {
                            id,
                            toolName: 'apply_patch',
                            args: patchArgs,
                            status: 'running' as const,
                        } as any,
                    },
                    {
                        type: 'tool-complete' as const,
                        timestamp: '',
                        toolCall: {
                            id,
                            toolName: 'apply_patch',
                            args: {},
                            result: result ?? '',
                            status: 'completed' as const,
                        } as any,
                    },
                ],
            };
        }

        it('detects single file creation via result text', () => {
            const turns = [
                makeApplyPatchResultTurn('tc0', 'Added 1 file(s): /tmp/plan.md'),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/plan.md');
        });

        it('detects file creation via Codex apply_patch add result text', () => {
            const turns = [
                makeApplyPatchResultTurn(
                    'tc0',
                    'add: /home/user/.coc/repos/ws-xjvuoc/notes/Plans/work-item-ai/get-work-item-tool.plan.md',
                ),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/home/user/.coc/repos/ws-xjvuoc/notes/Plans/work-item-ai/get-work-item-tool.plan.md');
        });

        it('detects multi-file creation via result text', () => {
            const turns = [
                makeApplyPatchResultTurn('tc0', 'Added 2 file(s): /tmp/a.md, /tmp/b.yaml'),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(2);
            expect(results.map(r => r.filePath)).toEqual(['/tmp/a.md', '/tmp/b.yaml']);
        });

        it('detects file path from tool-start string args', () => {
            const patchArgs = '*** Begin Patch\n*** Add File: /tmp/plan.md\n+# Plan\n+Content';
            const turns = [
                makeApplyPatchArgsTurn('tc0', patchArgs),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/plan.md');
        });

        it('ignores Modified files in result text', () => {
            const turns = [
                makeApplyPatchResultTurn('tc0', 'Modified 1 file(s): /tmp/existing.md'),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(0);
        });

        it('ignores Update File lines in tool-start args, detects Add File', () => {
            const patchArgs = [
                '*** Begin Patch',
                '*** Add File: /tmp/new.md',
                '+# New file',
                '*** Update File: /tmp/old.md',
                ' context line',
                '-old',
                '+new',
            ].join('\n');
            const turns = [
                makeApplyPatchArgsTurn('tc0', patchArgs),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/new.md');
        });

        it('filters out non-pinned extensions', () => {
            const turns = [
                makeApplyPatchResultTurn('tc0', 'Added 2 file(s): /tmp/script.js, /tmp/plan.md'),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/plan.md');
        });

        it('deduplicates paths from tool-start and tool-complete', () => {
            const patchArgs = '*** Begin Patch\n*** Add File: /tmp/plan.md\n+# Plan';
            const turns = [
                makeApplyPatchArgsTurn('tc0', patchArgs, 'Added 1 file(s): /tmp/plan.md'),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/plan.md');
        });

        it('detects apply_patch via name fallback (persisted data)', () => {
            const turns = [
                makePersistedTurn([{
                    name: 'apply_patch',
                    toolName: '',
                    args: {} as any,
                    result: 'Added 1 file(s): /tmp/persisted.md',
                }]),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/persisted.md');
        });

        it('resolves apply_patch via tool-start name in live SSE (unknown toolName)', () => {
            const turn: ClientConversationTurn = {
                role: 'assistant',
                content: '',
                timeline: [
                    {
                        type: 'tool-start' as const,
                        timestamp: '',
                        toolCall: {
                            id: 'tc0',
                            toolName: 'apply_patch',
                            args: '*** Begin Patch\n*** Add File: /tmp/sse.md\n+# SSE test',
                            status: 'running' as const,
                        } as any,
                    },
                    {
                        type: 'tool-complete' as const,
                        timestamp: '',
                        toolCall: {
                            id: 'tc0',
                            toolName: 'unknown',
                            args: {},
                            result: 'Added 1 file(s): /tmp/sse.md',
                            status: 'completed' as const,
                        },
                    },
                ],
            };
            const results = scanTurnsForCreatedFiles([turn]);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/sse.md');
        });
    });

    // ==================================================================
    // Unified tool set: edit-tool names now recognised
    // ==================================================================

    describe('edit-tool names (unified FILE_WRITE_TOOLS)', () => {
        it('detects edit_file tool call with path arg', () => {
            const turns = [
                makeTurn([{ toolName: 'edit_file', args: { path: '/tmp/notes.md' } }]),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/notes.md');
        });

        it('detects edit tool call with path arg', () => {
            const turns = [
                makeTurn([{ toolName: 'edit', args: { path: '/tmp/plan.md' } }]),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/plan.md');
        });

        it('detects str_replace_editor with path arg', () => {
            const turns = [
                makeTurn([{ toolName: 'str_replace_editor', args: { path: '/tmp/spec.yaml' } }]),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/spec.yaml');
        });

        it('detects str_replace_based_edit_tool with path arg', () => {
            const turns = [
                makeTurn([{ toolName: 'str_replace_based_edit_tool', args: { path: '/tmp/design.md' } }]),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/design.md');
        });

        it('still ignores read_file and other non-write tools', () => {
            const turns = [
                makeTurn([{ toolName: 'read_file', args: { path: '/tmp/notes.md' } }]),
            ];
            expect(scanTurnsForCreatedFiles(turns)).toHaveLength(0);
        });
    });

    describe('shell mv detection', () => {
        it('detects a goal file destination from a simple mv command', () => {
            const turns = [
                makeTurn([{
                    toolName: 'shell',
                    args: {
                        command: 'mv /tmp/title-generation-transform.plan.md /tmp/title-generation-transform.goal.md',
                    },
                }]),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/title-generation-transform.goal.md');
        });

        it('detects a quoted mv destination inside bash -lc command chains', () => {
            const turns = [
                makeTurn([{
                    toolName: 'shell',
                    args: {
                        command: "/bin/bash -lc 'mv \"/tmp/Plans/sdk provider/title generation.plan.md\" \"/tmp/Plans/sdk provider/title generation.goal.md\" && ls -l \"/tmp/Plans/sdk provider/title generation.goal.md\"'",
                    },
                }]),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/Plans/sdk provider/title generation.goal.md');
        });

        it('resolves shell mv command args from tool-start for live SSE completions', () => {
            const turns = [
                makeLiveSSETurn([{
                    id: 'tc0',
                    toolName: 'shell',
                    args: {
                        command: 'mv /tmp/live.plan.md /tmp/live.goal.md',
                    },
                }]),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/live.goal.md');
        });

        it('ignores mv destinations with non-pinned extensions', () => {
            const turns = [
                makeTurn([{
                    toolName: 'shell',
                    args: {
                        command: 'mv /tmp/diagram.md /tmp/diagram.png',
                    },
                }]),
            ];
            expect(scanTurnsForCreatedFiles(turns)).toHaveLength(0);
        });

        it('ignores unrelated shell commands with pinned file paths in output', () => {
            const turns = [
                makePersistedTurn([{
                    name: 'shell',
                    args: {
                        command: 'ls -l /tmp/title-generation-transform.goal.md',
                    },
                    result: '-rw-r--r-- 1 user user 123 /tmp/title-generation-transform.goal.md',
                }]),
            ];
            expect(scanTurnsForCreatedFiles(turns)).toHaveLength(0);
        });
    });

    // ==================================================================
    // Claude Code provider tools: PascalCase names + `file_path` arg.
    // Regression: these were silently dropped, so a `.goal.md` written
    // by a Claude session never surfaced the inline Ralph launch panel.
    // ==================================================================
    describe('Claude Code tool names (Write / Edit / MultiEdit, file_path arg)', () => {
        it('detects a Write tool call with a file_path arg', () => {
            const turns = [
                makeTurn([{ toolName: 'Write', args: { file_path: '/tmp/plan.md' } }]),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/plan.md');
        });

        it('detects a .goal.md written via the Write tool (the reported bug)', () => {
            const turns = [
                makeTurn([{
                    toolName: 'Write',
                    args: { file_path: '/repos/myrepo/Plans/feature/warm-indicator.goal.md' },
                }]),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/repos/myrepo/Plans/feature/warm-indicator.goal.md');
            expect(results[0].filePath.toLowerCase().endsWith('.goal.md')).toBe(true);
        });

        it('detects an Edit tool call with a file_path arg', () => {
            const turns = [
                makeTurn([{ toolName: 'Edit', args: { file_path: '/tmp/spec.md' } }]),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/spec.md');
        });

        it('detects a MultiEdit tool call with a file_path arg', () => {
            const turns = [
                makeTurn([{ toolName: 'MultiEdit', args: { file_path: '/tmp/design.md' } }]),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/design.md');
        });

        it('detects a Write call from persisted data (name field, file_path arg)', () => {
            const turns = [
                makePersistedTurn([{ name: 'Write', args: { file_path: '/tmp/persisted.goal.md' } }]),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/persisted.goal.md');
        });

        it('resolves a Write call from tool-start for live SSE completions', () => {
            const turns = [
                makeLiveSSETurn([{
                    id: 'tc0',
                    toolName: 'Write',
                    args: { file_path: '/tmp/live.goal.md' },
                }]),
            ];
            const results = scanTurnsForCreatedFiles(turns);
            expect(results).toHaveLength(1);
            expect(results[0].filePath).toBe('/tmp/live.goal.md');
        });

        it('still ignores the Read tool (normalizes to a non-write tool)', () => {
            const turns = [
                makeTurn([{ toolName: 'Read', args: { file_path: '/tmp/notes.md' } }]),
            ];
            expect(scanTurnsForCreatedFiles(turns)).toHaveLength(0);
        });
    });
});

// ============================================================================
// scanTurnsForPlanCanvas
// ============================================================================

/** Build an assistant turn with one plan-writer tool-complete entry (legacy `write_canvas` by default). */
function makeCanvasTurn(
    args: Record<string, unknown>,
    result: unknown,
    toolName = 'write_canvas',
): ClientConversationTurn {
    return {
        role: 'assistant',
        content: '',
        timeline: [{
            type: 'tool-complete' as const,
            timestamp: '',
            toolCall: {
                id: 'tc-canvas',
                toolName,
                args,
                result: typeof result === 'string' ? result : JSON.stringify(result),
                status: 'completed' as const,
            },
        }],
    };
}

describe('scanTurnsForPlanCanvas', () => {
    it('returns null for empty turns', () => {
        expect(scanTurnsForPlanCanvas([])).toBeNull();
    });

    it('returns null when no write_canvas has purpose "plan"', () => {
        const turns = [
            makeCanvasTurn({ title: 'Notes', content: '...', purpose: 'notes' }, { success: true, canvasId: 'notes-abc123' }),
            makeCanvasTurn({ title: 'Plain', content: '...' }, { success: true, canvasId: 'plain-abc123' }),
        ];
        expect(scanTurnsForPlanCanvas(turns)).toBeNull();
    });

    it('detects a plan-purpose canvas and returns its id and title', () => {
        const turns = [
            makeCanvasTurn(
                { title: 'Auth migration plan', content: '# Plan', purpose: 'plan' },
                { success: true, canvasId: 'auth-migration-plan-abc123', created: true },
            ),
        ];
        expect(scanTurnsForPlanCanvas(turns)).toEqual({
            canvasId: 'auth-migration-plan-abc123',
            title: 'Auth migration plan',
        });
    });

    it('detects a plan written with write_artifact from its artifactId', () => {
        const turns = [
            makeCanvasTurn(
                { title: 'Rollout plan', content: '# Plan', purpose: 'plan' },
                { success: true, artifactId: 'rollout-plan-abc123', kind: 'markdown', created: true },
                'write_artifact',
            ),
        ];
        expect(scanTurnsForPlanCanvas(turns)).toEqual({ canvasId: 'rollout-plan-abc123', title: 'Rollout plan' });
        expect(scanTurnsForPlanCanvas([
            makeCanvasTurn({ title: 'P', purpose: 'plan' }, '{"success":true,"artifactId":"p-1"', 'write_artifact'),
        ])).toEqual({ canvasId: 'p-1', title: 'P' });
    });

    it('ignores other tools that carry purpose "plan"', () => {
        expect(scanTurnsForPlanCanvas([
            makeCanvasTurn({ title: 'P', purpose: 'plan' }, { success: true, canvasId: 'p-1' }, 'read_artifact'),
        ])).toBeNull();
    });

    it('falls back to the canvasId as title when title is absent', () => {
        const turns = [
            makeCanvasTurn({ content: '# Plan', purpose: 'plan' }, { success: true, canvasId: 'plan-abc123' }),
        ];
        expect(scanTurnsForPlanCanvas(turns)).toEqual({ canvasId: 'plan-abc123', title: 'plan-abc123' });
    });

    it('returns the first plan canvas when several exist', () => {
        const turns = [
            makeCanvasTurn({ title: 'First', content: 'a', purpose: 'plan' }, { success: true, canvasId: 'first-aaa111' }),
            makeCanvasTurn({ title: 'Second', content: 'b', purpose: 'plan' }, { success: true, canvasId: 'second-bbb222' }),
        ];
        expect(scanTurnsForPlanCanvas(turns)?.canvasId).toBe('first-aaa111');
    });

    it('ignores a plan canvas whose result carries no canvasId', () => {
        const turns = [
            makeCanvasTurn({ title: 'Plan', content: 'a', purpose: 'plan' }, { success: false, error: 'boom' }),
        ];
        expect(scanTurnsForPlanCanvas(turns)).toBeNull();
    });

    it('resolves purpose from tool-start args when tool-complete args are empty (live SSE)', () => {
        const turns: ClientConversationTurn[] = [{
            role: 'assistant',
            content: '',
            timeline: [
                {
                    type: 'tool-start' as const,
                    timestamp: '',
                    toolCall: {
                        id: 'tc-live',
                        toolName: 'write_canvas',
                        args: { title: 'Live plan', content: '# Plan', purpose: 'plan' },
                        status: 'running' as const,
                    },
                },
                {
                    type: 'tool-complete' as const,
                    timestamp: '',
                    toolCall: {
                        id: 'tc-live',
                        toolName: 'unknown',
                        args: {},
                        result: JSON.stringify({ success: true, canvasId: 'live-plan-ccc333' }),
                        status: 'completed' as const,
                    },
                },
            ],
        }];
        expect(scanTurnsForPlanCanvas(turns)).toEqual({ canvasId: 'live-plan-ccc333', title: 'Live plan' });
    });

    it('parses canvasId from a non-JSON result string via regex fallback', () => {
        const turns = [
            makeCanvasTurn(
                { title: 'Plan', content: 'a', purpose: 'plan' },
                'Created canvas "canvasId":"plan-ddd444" ok',
            ),
        ];
        expect(scanTurnsForPlanCanvas(turns)?.canvasId).toBe('plan-ddd444');
    });
});

// ============================================================================
// scanTurnForArtifacts / scanTurnsForArtifacts
// ============================================================================

function artifactTurn(calls: Array<{ name: string; args?: Record<string, unknown>; result: unknown }>): ClientConversationTurn {
    return {
        role: 'assistant',
        content: '',
        timeline: calls.map((call, i) => ({
            type: 'tool-complete' as const,
            timestamp: '',
            toolCall: {
                id: `a${i}`, toolName: call.name, args: call.args ?? {}, status: 'completed' as const,
                result: typeof call.result === 'string' ? call.result : JSON.stringify(call.result),
            },
        })),
    };
}

describe('bareCocToolName', () => {
    it('strips the MCP bridge prefixes providers add', () => {
        expect(bareCocToolName('mcp__coc_llm_tools__write_artifact')).toBe('write_artifact');
        expect(bareCocToolName('coc_llm_tools-save_artifact_file')).toBe('save_artifact_file');
        expect(bareCocToolName('write_artifact')).toBe('write_artifact');
    });
});

describe('scanTurnForArtifacts', () => {
    it('collects successful writes from both writer tools, including bridged names', () => {
        const turn = artifactTurn([
            { name: 'write_artifact', args: { title: 'Plan', content: '#' }, result: { success: true, artifactId: 'plan-1', title: 'Plan', kind: 'markdown', revision: 1 } },
            { name: 'mcp__coc_llm_tools__save_artifact_file', args: { sourcePath: '/tmp/a.png' }, result: { success: true, artifactId: 'shot-1', title: 'a.png', kind: 'image', revision: 1, embed: 'artifact://shot-1' } },
            { name: 'coc_llm_tools-write_artifact', result: { success: true, artifactId: 'page-1', title: 'Page', kind: 'html', revision: 2 } },
        ]);
        expect(scanTurnForArtifacts(turn)).toEqual([
            { artifactId: 'plan-1', title: 'Plan', kind: 'markdown', revision: 1 },
            { artifactId: 'shot-1', title: 'a.png', kind: 'image', revision: 1 },
            { artifactId: 'page-1', title: 'Page', kind: 'html', revision: 2 },
        ]);
    });

    it('skips failures, unparseable results, other tools and Canvas reads', () => {
        const turn = artifactTurn([
            { name: 'write_artifact', result: { success: false, error: 'Revision conflict' } },
            { name: 'write_artifact', result: 'not json' },
            { name: 'read_artifact', result: { success: true, artifactId: 'x-1', title: 'X' } },
            { name: 'kusto_query', result: { success: true, canvasId: 'q-1' } },
        ]);
        expect(scanTurnForArtifacts(turn)).toEqual([]);
    });

    it('falls back to args for title and kind, then to the id', () => {
        const turn = artifactTurn([
            { name: 'write_artifact', args: { title: 'Notes', kind: 'code' }, result: { success: true, artifactId: 'n-1', revision: 1 } },
            { name: 'write_artifact', result: { success: true, artifactId: 'bare-1', revision: 3 } },
        ]);
        expect(scanTurnForArtifacts(turn)).toEqual([
            { artifactId: 'n-1', title: 'Notes', kind: 'code', revision: 1 },
            { artifactId: 'bare-1', title: 'bare-1', kind: '', revision: 3 },
        ]);
    });

    it('reads historical turns that only have toolCalls', () => {
        const turn: ClientConversationTurn = {
            role: 'assistant', content: '', timeline: [],
            toolCalls: [{ id: 't', toolName: 'write_artifact', args: {}, status: 'completed', result: JSON.stringify({ success: true, artifactId: 'h-1', title: 'Old', kind: 'markdown', revision: 1 }) }],
        };
        expect(scanTurnForArtifacts(turn).map(ref => ref.artifactId)).toEqual(['h-1']);
    });
});

describe('scanTurnsForArtifacts', () => {
    it('lists each artifact once in first-write order with its latest revision', () => {
        const turns = [
            artifactTurn([{ name: 'write_artifact', result: { success: true, artifactId: 'a-1', title: 'A', kind: 'markdown', revision: 1 } }]),
            artifactTurn([{ name: 'write_artifact', result: { success: true, artifactId: 'b-1', title: 'B', kind: 'svg', revision: 1 } }]),
            // An older-transcript update that names neither title nor kind keeps what the create said.
            artifactTurn([{ name: 'write_artifact', result: { success: true, artifactId: 'a-1', revision: 4 } }]),
        ];
        expect(scanTurnsForArtifacts(turns)).toEqual([
            { artifactId: 'a-1', title: 'A', kind: 'markdown', revision: 4 },
            { artifactId: 'b-1', title: 'B', kind: 'svg', revision: 1 },
        ]);
    });

    it('returns nothing for a chat without artifact writes', () => {
        expect(scanTurnsForArtifacts([{ role: 'user', content: 'hi', timeline: [] }])).toEqual([]);
    });
});

describe('scanTurnsForPlanCanvas with bridged tool names', () => {
    it('detects a plan written through the MCP bridge', () => {
        const turn = artifactTurn([{ name: 'mcp__coc_llm_tools__write_artifact', args: { purpose: 'plan', title: 'Rollout' }, result: { success: true, artifactId: 'rollout-1', revision: 1 } }]);
        expect(scanTurnsForPlanCanvas([turn])).toEqual({ canvasId: 'rollout-1', title: 'Rollout' });
    });
});
