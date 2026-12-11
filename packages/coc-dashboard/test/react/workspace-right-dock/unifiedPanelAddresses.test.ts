/**
 * unifiedPanelAddresses — the phase 1 `coc://` addresses: parsing (case,
 * trailing slash, query/hash rejection, unknown hosts), formatting and the
 * label a web tab shows for each page.
 */
import { describe, expect, it } from 'vitest';
import {
    ARTIFACT_ADDRESS_INVALID,
    artifactIdOfAddress,
    CANVAS_ADDRESS_INVALID,
    canvasIdOfAddress,
    COC_ADDRESS_INVALID,
    COC_ADDRESS_UNSUPPORTED,
    cocAddressLabel,
    formatCocAddress,
    isCocAddressText,
    parseCocAddress,
} from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelAddresses';
import { browserLabelForUrl } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedBrowserTabs';

describe('parseCocAddress', () => {
    it.each([
        ['coc://settings', { kind: 'settings' }],
        ['coc://terminal', { kind: 'terminal' }],
        ['coc://todo', { kind: 'todo' }],
        ['coc://todo/item-1', { kind: 'todo', itemId: 'item-1' }],
        ['COC://SETTINGS', { kind: 'settings' }],
        ['Coc://Todo/Item-A', { kind: 'todo', itemId: 'Item-A' }],
        ['coc://terminal/', { kind: 'terminal' }],
        ['coc://todo/item-1/', { kind: 'todo', itemId: 'item-1' }],
        ['  coc://settings  ', { kind: 'settings' }],
        ['coc://todo/a%20b', { kind: 'todo', itemId: 'a b' }],
        ['coc://canvas/plan-1', { kind: 'canvas', canvasId: 'plan-1' }],
        ['COC://Canvas/Plan-1/', { kind: 'canvas', canvasId: 'Plan-1' }],
        ['coc://artifact/plan-1', { kind: 'artifact', artifactId: 'plan-1' }],
        ['COC://Artifact/Plan-1/', { kind: 'artifact', artifactId: 'Plan-1' }],
        ['coc://notes', { kind: 'notes' }],
        ['coc://ralph/ralph-1-abc', { kind: 'ralph', sessionId: 'ralph-1-abc' }],
        ['COC://Ralph/ralph%201/', { kind: 'ralph', sessionId: 'ralph 1' }],
        ['coc://notes/Plans/Release.md', { kind: 'notes', notePath: 'Plans/Release.md' }],
        ['coc://notes/My%20Note.md/', { kind: 'notes', notePath: 'My Note.md' }],
        ['coc://git', { kind: 'git' }],
        ['COC://GIT/', { kind: 'git' }],
        ['coc://git/member/repo-2', { kind: 'git', gitMemberId: 'repo-2' }],
        ['coc://git/member', { kind: 'git' }],
        ['coc://git/abc123', { kind: 'git', view: { type: 'commit', hash: 'abc123' } }],
        ['coc://git/abc123/src%2Findex.ts', { kind: 'git', view: { type: 'commit-file', hash: 'abc123', filePath: 'src/index.ts' } }],
        ['coc://git/branch-range', { kind: 'git', view: { type: 'branch-range' } }],
        ['coc://git/branch-range/src%2Findex.ts', { kind: 'git', view: { type: 'branch-file', filePath: 'src/index.ts' } }],
        ['coc://git/working-changes', { kind: 'git', view: { type: 'working-tree-all' } }],
        ['coc://git/member/repo-2/abc123', { kind: 'git', gitMemberId: 'repo-2', view: { type: 'commit', hash: 'abc123' } }],
        [
            'coc://git/member/repo-2/branch-range/src%2Findex.ts',
            { kind: 'git', gitMemberId: 'repo-2', view: { type: 'branch-file', filePath: 'src/index.ts' } },
        ],
    ])('parses %j', (text, expected) => {
        expect(parseCocAddress(text)).toEqual(expected);
    });

    it.each(['coc://file/a.ts', 'coc://calendar'])('reports unknown host %j as not supported yet', text => {
        expect(parseCocAddress(text)).toEqual({ error: COC_ADDRESS_UNSUPPORTED });
    });

    it.each([
        'coc://settings?tab=ai', 'coc://todo#x', 'coc://todo/a?b', 'coc://', 'coc:///settings', 'coc://settings/extra',
        'coc://todo/a/b', 'coc://todo//a', 'coc://todo/%E0%A4%A', 'https://settings', 'settings', 'coc:settings',
        'coc://canvas', 'coc://canvas/', 'coc://canvas/plan/extra', 'coc://canvas/bad id', 'coc://canvas/_no',
        'coc://artifact', 'coc://artifact/plan/extra', 'coc://artifact/bad id',
        'coc://notes/../secret', 'coc://notes//Plans', 'coc://notes/./here',
        'coc://git/abc123/path/extra', 'coc://git/member/repo-2/abc123/path/extra',
        'coc://git/member//abc123', 'coc://git/%E0%A4%A',
        'coc://ralph', 'coc://ralph/a/b', 'coc://ralph/%E0%A4%A',
    ])('rejects %j', text => {
        expect(parseCocAddress(text)).toEqual({ error: COC_ADDRESS_INVALID });
    });

    it.each([
        ['canvas://compact-git-review-toolbar-interactive-poc-e06be1', 'compact-git-review-toolbar-interactive-poc-e06be1'],
        ['CANVAS://Plan-1', 'Plan-1'],
        ['  canvas://plan-1/  ', 'plan-1'],
    ])('parses the canvas:// alias %j as the coc://canvas page', (text, canvasId) => {
        expect(parseCocAddress(text)).toEqual({ kind: 'canvas', canvasId });
        expect(formatCocAddress({ kind: 'canvas', canvasId })).toBe(`coc://canvas/${canvasId}`);
    });

    it.each([
        'canvas://', 'canvas:///plan', 'canvas://bad id', 'canvas://_no', 'canvas://plan/extra', 'canvas://plan?x=1',
        'canvas://plan#x', 'canvas://plan%2D1', `canvas://${'a'.repeat(129)}`,
    ])('rejects malformed canvas:// alias %j', text => {
        expect(isCocAddressText(text)).toBe(true);
        expect(parseCocAddress(text)).toEqual({ error: CANVAS_ADDRESS_INVALID });
    });

    it.each([
        ['artifact://plan-1', 'plan-1'],
        ['ARTIFACT://Plan-1/', 'Plan-1'],
    ])('parses the artifact:// alias %j as the coc://artifact page', (text, artifactId) => {
        expect(parseCocAddress(text)).toEqual({ kind: 'artifact', artifactId });
        expect(formatCocAddress({ kind: 'artifact', artifactId })).toBe(`coc://artifact/${artifactId}`);
    });

    it.each(['artifact://', 'artifact://bad id', 'artifact://plan/extra'])('rejects malformed artifact:// alias %j', text => {
        expect(isCocAddressText(text)).toBe(true);
        expect(parseCocAddress(text)).toEqual({ error: ARTIFACT_ADDRESS_INVALID });
    });

    it('reads the record id of canvas and artifact pages only from their own address', () => {
        expect(artifactIdOfAddress('coc://artifact/plan-1')).toBe('plan-1');
        expect(artifactIdOfAddress('coc://canvas/plan-1')).toBeNull();
        expect(canvasIdOfAddress('coc://artifact/plan-1')).toBeNull();
        expect(artifactIdOfAddress(undefined)).toBeNull();
    });

    it('detects coc:// text regardless of validity', () => {
        expect(isCocAddressText('Canvas://x')).toBe(true);
        expect(isCocAddressText('canvas:x')).toBe(false);
        expect(isCocAddressText(' COC://git')).toBe(true);
        expect(isCocAddressText('https://example.com')).toBe(false);
        expect(isCocAddressText('coc')).toBe(false);
    });

    it('round-trips through formatCocAddress', () => {
        for (const text of [
            'coc://settings', 'coc://terminal', 'coc://todo', 'coc://todo/item-1', 'coc://todo/a%20b', 'coc://canvas/plan-1', 'coc://artifact/plan-1',
            'coc://notes', 'coc://notes/Plans/Release.md', 'coc://notes/My%20Note.md',
            'coc://git', 'coc://git/member/repo-2', 'coc://git/abc123', 'coc://git/abc123/src%2Findex.ts',
            'coc://git/branch-range', 'coc://git/branch-range/src%2Findex.ts', 'coc://git/working-changes',
            'coc://git/member/repo-2/abc123', 'coc://git/member/repo-2/branch-range/src%2Findex.ts',
            'coc://ralph/ralph-1-abc', 'coc://ralph/ralph%201',
        ]) {
            const parsed = parseCocAddress(text);
            expect('error' in parsed).toBe(false);
            if (!('error' in parsed)) expect(formatCocAddress(parsed)).toBe(text);
        }
    });
});

describe('coc:// labels', () => {
    it('labels each page and web tabs at its address', () => {
        expect(cocAddressLabel({ kind: 'settings' })).toBe('Settings');
        expect(cocAddressLabel({ kind: 'terminal' })).toBe('Terminal');
        expect(cocAddressLabel({ kind: 'todo', itemId: 'x' })).toBe('To-do');
        expect(cocAddressLabel({ kind: 'canvas', canvasId: 'plan-1' })).toBe('Canvas');
        expect(browserLabelForUrl('coc://canvas/plan-1')).toBe('Canvas');
        expect(cocAddressLabel({ kind: 'artifact', artifactId: 'plan-1' })).toBe('Artifact');
        expect(browserLabelForUrl('coc://artifact/plan-1')).toBe('Artifact');
        expect(cocAddressLabel({ kind: 'notes', notePath: 'Plans/Release.md' })).toBe('Notes');
        expect(browserLabelForUrl('coc://notes/Plans/Release.md')).toBe('Notes');
        expect(browserLabelForUrl('coc://todo/item-1')).toBe('To-do');
        expect(cocAddressLabel({ kind: 'git' })).toBe('Git');
        expect(cocAddressLabel({ kind: 'ralph', sessionId: 's-1' })).toBe('Ralph');
        expect(browserLabelForUrl('coc://ralph/s-1')).toBe('Ralph');
        expect(browserLabelForUrl('coc://git')).toBe('Git');
        expect(browserLabelForUrl('coc://git/member/repo-2/abc123')).toBe('Git');
        expect(browserLabelForUrl('https://example.com/a')).toBe('example.com');
    });
});
