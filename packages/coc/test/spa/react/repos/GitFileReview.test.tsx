import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useState } from 'react';
import { readFileSync } from 'fs';
import { join } from 'path';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { GitFileReview, NAV_WIDTH_STORAGE_KEY } from '../../../../src/server/spa/client/react/features/git/diff/GitFileReview';
import { commonReviewDirectory, filterReviewFiles, groupReviewFiles, reviewFileKind } from '../../../../src/server/spa/client/react/features/git/diff/gitReviewFiles';
import type { DiffSource } from '../../../../src/server/spa/client/react/features/git/diff/diffSource';
import { gitReviewFileControl, openGitReviewFileMenu } from '../../helpers/gitReviewFileMenu';

const hideViewed = () => { const status = screen.getByLabelText('Change status filter') as HTMLSelectElement; fireEvent.change(status, { target: { value: `${status.value}:unviewed` } }); };

const panel = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/server/spa/client/react/features/git/diff/FileDiffPanel', () => ({
    FileDiffPanel: (props: any) => { panel(props); return <div data-testid="focused-diff">{props.filePath}<button onClick={() => props.onNavigateToFile(props.source.files.at(-1), 'last')}>Last hunk in last file</button></div>; },
}));
const files = [
    { path: 'src/z.ts', status: 'modified', additions: 4, deletions: 2 },
    { path: 'src/a.ts', oldPath: 'old/name.ts', status: 'R100', additions: 1, deletions: 0 },
    { path: 'test/a.test.ts', status: 'A', additions: 20, deletions: 0 },
    { path: 'docs/README.md', status: 'D', additions: 0, deletions: 5 },
];
const source = { files: [], cacheKey: 'commit:abc', label: 'Commit abc' } as unknown as DiffSource;
const props = { workspaceId: 'ws', attachmentDestinationId: 'remote:one:ws', comparisonKey: 'abc', files, source };
const nav = () => screen.getByRole('complementary', { name: 'Changed files' });
function open(path: string) { fireEvent.click(nav().querySelector(`[data-file-path="${path}"]`)!); }
const fileMenu = openGitReviewFileMenu, fileControl = gitReviewFileControl;
beforeEach(() => panel.mockClear());

describe('compact focused Git review', () => {
    it('mounts exactly one real file panel for 150 files and keeps owner/source intact', () => {
        const many = Array.from({ length: 150 }, (_, i) => ({ ...files[0], path: `src/${i}.ts` }));
        render(<GitFileReview {...props} files={many} />);
        expect(screen.getAllByTestId('focused-diff')).toHaveLength(1);
        expect(panel.mock.calls.at(-1)![0]).toMatchObject({ workspaceId: 'ws', attachmentDestinationId: 'remote:one:ws', source: { cacheKey: 'commit:abc' } });
        expect(nav().querySelectorAll('[data-file-path]')).toHaveLength(150);
        expect(new Set(panel.mock.calls.map(([p]) => p.filePath)).size).toBe(1);
        open('src/99.ts');
        expect(screen.getByTestId('focused-diff').textContent).toContain('src/99.ts');
        expect(screen.getAllByTestId('focused-diff')).toHaveLength(1);
    });
    it('shares tree and flat order with the file diff source after filtering', () => {
        render(<GitFileReview {...props} />);
        fireEvent.click(screen.getByRole('button', { name: 'Tree', exact: true }));
        expect(panel.mock.calls.at(-1)![0].source.files).toEqual(['docs/README.md', 'src/a.ts', 'src/z.ts', 'test/a.test.ts']);
        fireEvent.click(screen.getByRole('button', { name: 'Flat', exact: true }));
        expect(panel.mock.calls.at(-1)![0].source.files).toEqual(files.map(file => file.path));
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'src/' } });
        expect(panel.mock.calls.at(-1)![0].source.files).toEqual(['src/z.ts', 'src/a.ts']);
        open('src/z.ts');
        fireEvent.click(fileControl('Next file'));
        expect(panel.mock.calls.at(-1)![0].filePath).toBe('src/a.ts');
    });
    it('groups directories, leads with basename, and searches old rename paths', () => {
        render(<GitFileReview {...props} />);
        expect(within(nav()).getByRole('button', { name: /src 2/ }).getAttribute('aria-expanded')).toBe('true');
        expect(nav().querySelector('[data-file-path="src/a.ts"] strong')?.textContent).toBe('a.ts');
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'OLD/NAME' } });
        expect(nav().querySelectorAll('[data-file-path]')).toHaveLength(1);
        expect(panel.mock.calls.at(-1)![0].filePath).toBe('src/a.ts');
    });
    it('shows the shared folder once and group headers relative to it, without repeating folders on rows', () => {
        const nested = [
            { path: 'packages/conn/src/shared/messaging/index.ts', status: 'M' },
            { path: 'packages/conn/src/whatsapp/connector.ts', status: 'A' },
            { path: 'packages/conn/test/shared/messaging.test.ts', status: 'M' },
            { path: 'packages/conn/src/whatsapp/new.ts', oldPath: 'packages/conn/src/old.ts', status: 'R100' },
        ];
        render(<GitFileReview {...props} files={nested} />);
        expect(screen.getByTestId('git-review-group-root')).toHaveTextContent('packages/conn/');
        const headers = Array.from(nav().querySelectorAll('.git-review-directory'));
        expect(headers.map(header => header.querySelector('span[title]')?.textContent)).toEqual(['src/shared/messaging', 'src/whatsapp', 'test/shared']);
        expect(headers.map(header => header.getAttribute('aria-label'))).toContain('packages/conn/src/whatsapp 2 files');
        expect(nav().querySelector('[data-file-path="packages/conn/src/whatsapp/connector.ts"] small')).toBeNull();
        expect(nav().querySelector('[data-file-path="packages/conn/src/whatsapp/new.ts"] small')?.textContent).toBe('packages/conn/src/old.ts → packages/conn/src/whatsapp');
        fireEvent.click(screen.getByRole('button', { name: 'Flat', exact: true }));
        expect(screen.queryByTestId('git-review-group-root')).toBeNull();
        expect(nav().querySelector('[data-file-path="packages/conn/src/whatsapp/connector.ts"] small')?.textContent).toBe('packages/conn/src/whatsapp');
    });
    it('omits the shared folder line when groups share no folder', () => {
        render(<GitFileReview {...props} />);
        expect(screen.queryByTestId('git-review-group-root')).toBeNull();
        expect(within(nav()).getByRole('button', { name: /src 2/ }).querySelector('span[title]')?.textContent).toBe('src');
    });
    it('applies kind/status filters to the diff and cross-file navigation', () => {
        render(<GitFileReview {...props} />);
        fireEvent.change(screen.getByLabelText('File type filter'), { target: { value: 'source' } });
        expect(panel.mock.calls.at(-1)![0].source.files).toEqual(['src/a.ts', 'src/z.ts']);
        fireEvent.change(screen.getByLabelText('Change status filter'), { target: { value: 'R' } });
        expect(panel.mock.calls.at(-1)![0].source.files).toEqual(['src/a.ts']);
    });
    it('retains selection while collapsing directories and across overview', () => {
        render(<GitFileReview {...props} />); open('src/z.ts');
        fireEvent.click(within(nav()).getByRole('button', { name: /src 2/ }));
        expect(nav().querySelector('[data-file-path="src/z.ts"]')).toBeNull();
        expect(screen.getByTestId('focused-diff').textContent).toContain('src/z.ts');
        fireEvent.click(fileControl('Overview'));
        expect(screen.queryByTestId('focused-diff')).toBeNull();
        fireEvent.click(fileControl('Read diff'));
        expect(screen.getByTestId('focused-diff').textContent).toContain('src/z.ts');
    });
    it('marks viewed explicitly, hides viewed files, and recovers from an empty filter', () => {
        render(<GitFileReview {...props} />); open('src/z.ts');
        fireEvent.click(fileControl('Mark viewed'));
        expect(screen.getByRole('progressbar').getAttribute('value')).toBe('1');
        hideViewed();
        expect(nav().querySelector('[data-file-path="src/z.ts"]')).toBeNull();
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'no such file' } });
        expect(screen.queryByTestId('focused-diff')).toBeNull();
        fireEvent.click(within(nav()).getByRole('button', { name: 'Clear filters' }));
        expect(nav().querySelectorAll('[data-file-path]')).toHaveLength(4);
    });
    it.each(['owner', 'comparison', 'workspace'])('resets search, viewed state and disclosure on %s change', change => {
        const view = render(<GitFileReview {...props} />); open('src/z.ts');
        fireEvent.click(fileControl('Mark viewed'));
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'src' } });
        view.rerender(<GitFileReview {...props} {...(change === 'owner' ? { attachmentDestinationId: 'remote:two:ws' } : change === 'workspace' ? { workspaceId: 'ws2' } : { comparisonKey: 'def' })} />);
        expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('');
        expect(screen.getByRole('progressbar').getAttribute('value')).toBe('0');
        expect(nav().querySelectorAll('[data-file-path]')).toHaveLength(4);
    });
    it('supports arrow/home/end file navigation and first/last hunk targets', () => {
        const onSelect = vi.fn(); render(<GitFileReview {...props} onSelect={onSelect} />); open('src/a.ts');
        const button = nav().querySelector('[data-file-path="src/a.ts"]')!;
        fireEvent.keyDown(button, { key: 'ArrowDown' });
        expect(onSelect).toHaveBeenLastCalledWith('src/z.ts', 'first');
        expect(document.activeElement?.getAttribute('data-file-path')).toBe('src/z.ts');
        fireEvent.click(screen.getByRole('button', { name: 'Last hunk in last file' }));
        expect(onSelect).toHaveBeenLastCalledWith('test/a.test.ts', 'last');
        expect(panel.mock.calls.at(-1)![0].initialHunkTarget).toBe('last');
    });
    it('opens the narrow drawer with search focus, traps Tab and returns focus on Escape', () => {
        render(<GitFileReview {...props} />);
        const trigger = screen.getByRole('button', { name: 'Files · 4' });
        fireEvent.click(trigger);
        expect(document.activeElement).toBe(screen.getByRole('textbox'));
        fireEvent.keyDown(nav(), { key: 'Escape' });
        expect(trigger.getAttribute('aria-expanded')).toBe('false');
        expect(document.activeElement).toBe(trigger);
    });
    it('reveals a routed or priority-selected file outside the current filters', () => {
        const view = render(<GitFileReview {...props} selectedPath="src/a.ts" />);
        fireEvent.change(screen.getByLabelText('File type filter'), { target: { value: 'docs' } });
        view.rerender(<GitFileReview {...props} selectedPath="test/a.test.ts" />);
        expect(screen.getByTestId('focused-diff').textContent).toContain('test/a.test.ts');
        expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('');
    });
    it('gives definition routing the whole comparison and shows a filtered target without dropping filters', () => {
        const Host = () => {
            const [selected, setSelected] = useState<string | null>('src/z.ts');
            return <GitFileReview {...props} selectedPath={selected} onSelect={setSelected} />;
        };
        render(<Host />);
        fireEvent.change(screen.getByLabelText('File type filter'), { target: { value: 'source' } });
        const filtered = panel.mock.calls.at(-1)![0];
        expect(filtered.source.files).toEqual(['src/a.ts', 'src/z.ts']);
        expect(filtered.definitionFiles).toEqual(files.map(file => file.path));
        // A definition jump selects a file the Source filter hides; the host echoes it back.
        act(() => { filtered.onNavigateToFile('docs/README.md', 'first'); });
        expect(screen.getByTestId('focused-diff').textContent).toContain('docs/README.md');
        expect(screen.getByLabelText('File type filter')).toHaveValue('source');
        expect(nav().querySelector('[data-file-path="docs/README.md"]')).toBeNull();
        expect(screen.getByTestId('git-review-hidden-selection').textContent).toContain('README.md');
        // Back to a visible file clears the notice; filters still hold.
        act(() => { panel.mock.calls.at(-1)![0].onNavigateToFile('src/z.ts', 'first'); });
        expect(screen.getByTestId('focused-diff').textContent).toContain('src/z.ts');
        expect(screen.queryByTestId('git-review-hidden-selection')).toBeNull();
        expect(panel.mock.calls.at(-1)![0].source.files).toEqual(['src/a.ts', 'src/z.ts']);
        act(() => { panel.mock.calls.at(-1)![0].onNavigateToFile('test/a.test.ts', 'first'); });
        fireEvent.click(within(screen.getByTestId('git-review-hidden-selection')).getByRole('button', { name: 'Clear filters' }));
        expect(nav().querySelector('[data-file-path="test/a.test.ts"]')).not.toBeNull();
        expect(screen.getByTestId('focused-diff').textContent).toContain('test/a.test.ts');
    });
    it('shows loading and errors without mounting a diff; retries metadata', () => {
        const retry = vi.fn(); const view = render(<GitFileReview {...props} loading />);
        expect(screen.getByRole('status').textContent).toContain('Loading files');
        expect(panel).not.toHaveBeenCalled();
        view.rerender(<GitFileReview {...props} error="Offline" onRetry={retry} />);
        expect(screen.getByRole('alert').textContent).toContain('Offline');
        fireEvent.click(screen.getByRole('button', { name: 'Retry' })); expect(retry).toHaveBeenCalledOnce();
        expect(panel).not.toHaveBeenCalled();
    });
});

describe('mark viewed navigation', () => {
    it('keeps the overview open when marking its selected file', () => {
        render(<GitFileReview {...props} />);
        fireEvent.click(fileControl('Overview'));
        fireEvent.click(fileControl('Mark viewed'));
        expect(screen.queryByTestId('focused-diff')).toBeNull();
        expect(fileControl('Read diff')).toBeTruthy();
    });
    it('follows directory display order and shares normal selection and hunk targets', () => {
        const onSelect = vi.fn();
        render(<GitFileReview {...props} onSelect={onSelect} />);
        open('docs/README.md');
        const toggle = fileControl('Mark viewed');
        toggle.focus();
        fireEvent.click(toggle);
        expect(onSelect).toHaveBeenLastCalledWith('src/a.ts', 'first');
        expect(nav().querySelector('[aria-current="true"]')?.getAttribute('data-file-path')).toBe('src/a.ts');
        expect(screen.getByTestId('focused-diff').textContent).toContain('src/a.ts');
        expect(document.activeElement).toBe(toggle);
        open('docs/README.md');
        onSelect.mockClear();
        fireEvent.click(fileControl('Viewed'));
        expect(onSelect).not.toHaveBeenCalled();
        expect(screen.getByTestId('focused-diff').textContent).toContain('docs/README.md');
    });
    it.each([false, true])('does not skip or wrap with hide viewed = %s', hide => {
        render(<GitFileReview {...props} />);
        open('src/a.ts');
        if (hide) hideViewed();
        fireEvent.click(fileControl('Mark viewed'));
        expect(screen.getByTestId('focused-diff').textContent).toContain('src/z.ts');
        fireEvent.click(fileControl('Mark viewed'));
        expect(screen.getByTestId('focused-diff').textContent).toContain('test/a.test.ts');
        fireEvent.click(fileControl('Mark viewed'));
        expect(screen.getByTestId('focused-diff').textContent).toContain('test/a.test.ts');
        expect(fileControl('Viewed').getAttribute('aria-pressed')).toBe('true');
        expect(fileControl('Next file')).toHaveProperty('disabled', true);
    });
    it('does not advance on a failed review update', async () => {
        const onSelect = vi.fn();
        render(<GitFileReview {...props} onSelect={onSelect} onToggleReviewed={() => Promise.reject(new Error('offline'))} />);
        onSelect.mockClear();
        const markViewed = fileControl('Mark viewed');
        await act(async () => fireEvent.click(markViewed));
        expect(onSelect).not.toHaveBeenCalled();
        expect(screen.getByTestId('focused-diff').textContent).toContain('docs/README.md');
    });
    it.each(['owner/comparison', 'source'])('ignores delayed completion after switching %s', async change => {
        let complete!: () => void;
        const onSelect = vi.fn();
        const view = render(<GitFileReview {...props} onSelect={onSelect} onToggleReviewed={() => new Promise<void>(resolve => { complete = resolve; })} />);
        fireEvent.click(fileControl('Mark viewed'));
        view.rerender(<GitFileReview {...props} {...(change === 'source' ? { source: { ...source, cacheKey: 'new-source' } } : { attachmentDestinationId: "remote:other:ws", comparisonKey: "other" })} onSelect={onSelect} />);
        onSelect.mockClear();
        await act(async () => complete());
        expect(onSelect).not.toHaveBeenCalled();
        expect(screen.getByTestId('focused-diff').textContent).toContain('docs/README.md');
    });
});

describe('changed-file category counts', () => {
    const typeSelect = () => within(nav()).getByRole('combobox', { name: 'File type filter' }) as HTMLSelectElement;
    const pick = (label: string) => fireEvent.change(typeSelect(), { target: { value: label.toLowerCase() } });
    function expectCounts(counts: number[], selected = 'All') {
        expect(Array.from(typeSelect().options, option => option.textContent)).toEqual(
            ['All', 'Source', 'Tests', 'Docs'].map((label, index) => `Type: ${label} (${counts[index]})`));
        expect(typeSelect().selectedOptions[0].textContent).toBe(`Type: ${selected} (${counts[['All', 'Source', 'Tests', 'Docs'].indexOf(selected)]})`);
    }
    it('shows a plain heading and all four totals using existing category precedence', () => {
        const changed = [files[0], files[2], { path: 'tests/README.md', status: 'M' }, files[3], { path: 'AGENTS.md', status: 'A' }];
        render(<GitFileReview {...props} files={changed} />);
        // Commit/PR review shares the working-tree navigator header: title, matching count, layout toggles.
        expect(nav().querySelector('.git-review-filter-title strong > span:first-child')?.textContent).toBe('Changed files');
        expect(nav()).toHaveClass('git-review-nav-compact');
        expect(nav().querySelector('.git-review-file-count')).toHaveTextContent('5');
        expect(nav().querySelector('.git-review-filter-title [aria-label="File list view"]')).toBeTruthy();
        expectCounts([5, 1, 2, 2]);
    });
    it('keeps all totals when switching categories and preserves a still-visible selection', () => {
        render(<GitFileReview {...props} />);
        open('src/z.ts');
        pick('Source');
        expectCounts([4, 2, 1, 1], 'Source');
        expect(screen.getByTestId('focused-diff').textContent).toContain('src/z.ts');
        for (const [label, paths] of [
            ['Tests', ['test/a.test.ts']], ['Docs', ['docs/README.md']],
            ['All', ['docs/README.md', 'src/a.ts', 'src/z.ts', 'test/a.test.ts']],
        ] as const) {
            pick(label);
            expectCounts([4, 2, 1, 1], label);
            expect(panel.mock.calls.at(-1)![0].source.files).toEqual(paths);
        }
    });
    it('keeps full-comparison totals through search, status and hide-viewed filters', () => {
        render(<GitFileReview {...props} reviewedFiles={new Set(['src/a.ts'])} />);
        pick('Source');
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'OLD/NAME' } });
        fireEvent.change(screen.getByLabelText('Change status filter'), { target: { value: 'R' } });
        expect(panel.mock.calls.at(-1)![0].source.files).toEqual(['src/a.ts']);
        hideViewed();
        expect(nav().querySelectorAll('[data-file-path]')).toHaveLength(0);
        expectCounts([4, 2, 1, 1], 'Source');
        fireEvent.click(within(nav()).getByRole('button', { name: 'Clear filters' }));
        expectCounts([4, 2, 1, 1]);
        expect(nav().querySelectorAll('[data-file-path]')).toHaveLength(4);
    });
    it('refreshes totals with changed data without resetting category or selection and includes zeros', () => {
        const view = render(<GitFileReview {...props} />);
        open('src/z.ts');
        pick('Source');
        view.rerender(<GitFileReview {...props} files={[files[0], { path: 'notes/new.md', status: 'A' }]} />);
        expectCounts([2, 1, 0, 1], 'Source');
        expect(screen.getByTestId('focused-diff').textContent).toContain('src/z.ts');
        view.rerender(<GitFileReview {...props} files={[]} />);
        expectCounts([0, 0, 0, 0], 'Source');
        expect(screen.queryByTestId('focused-diff')).toBeNull();
    });
    it('offers hide viewed inside the status dropdown, combined with the file status, with no separate row', () => {
        render(<GitFileReview {...props} reviewedFiles={new Set(['src/a.ts'])} />);
        expect(within(nav()).queryByRole('checkbox')).toBeNull();
        expect(within(nav()).queryByLabelText('Hide viewed')).toBeNull();
        const status = within(nav()).getByRole('combobox', { name: 'Change status filter' }) as HTMLSelectElement;
        expect(Array.from(status.querySelectorAll('optgroup'), group => group.label)).toEqual(['All files', 'Hide viewed']);
        fireEvent.change(status, { target: { value: 'R:unviewed' } });
        expect(status.selectedOptions[0].textContent).toBe('Status: Renamed · unviewed');
        expect(nav().querySelectorAll('[data-file-path]')).toHaveLength(0);
        fireEvent.change(status, { target: { value: 'all:unviewed' } });
        expect(Array.from(nav().querySelectorAll('[data-file-path]'), el => el.getAttribute('data-file-path')).sort())
            .toEqual(['docs/README.md', 'src/z.ts', 'test/a.test.ts']);
        fireEvent.change(typeSelect(), { target: { value: 'source' } });
        expect(panel.mock.calls.at(-1)![0].source.files).toEqual(['src/z.ts']);
        fireEvent.change(status, { target: { value: 'R' } });
        expect(panel.mock.calls.at(-1)![0].source.files).toEqual(['src/a.ts']);
    });
    it('allows filter controls to wrap within narrow drawers and resized sidebars', () => {
        const css = readFileSync(join(__dirname, '../../../../src/server/spa/client/react/features/git/diff/git-file-review.css'), 'utf8');
        expect(css).toMatch(/\.git-review-filter-row\{[^}]*flex-wrap:wrap/);
    });
    it('puts the type and status dropdowns on one keyboard-operable row in place of the type tabs', () => {
        render(<GitFileReview {...props} />);
        const status = within(nav()).getByRole('combobox', { name: 'Change status filter' }) as HTMLSelectElement;
        expect(typeSelect().parentElement).toBe(status.parentElement);
        expect(typeSelect().compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(within(nav()).queryByRole('group', { name: 'File kind filter' })).toBeNull();
        expect(within(nav()).queryByRole('button', { name: /^(All|Source|Tests|Docs) \d/ })).toBeNull();
        expect(status.selectedOptions[0].textContent).toBe('Status: All');
        expect(Array.from(status.options, option => option.textContent)).toContain('Status: Renamed');
        typeSelect().focus();
        expect(document.activeElement).toBe(typeSelect());
        const css = readFileSync(join(__dirname, '../../../../src/server/spa/client/react/features/git/diff/git-file-review.css'), 'utf8');
        expect(css).toMatch(/\.git-review-type-filters\{[^}]*flex-wrap:nowrap/);
        expect(css).toMatch(/\.git-review-type-filters select\{[^}]*min-width:0[^}]*text-overflow:ellipsis/);
    });
});

describe('single-row review toolbar', () => {
    const toolbar = () => screen.getByTestId('git-review-toolbar');
    it('keeps a compact file summary in the toolbar and the file controls in its dropdown', () => {
        const onToggle = vi.fn();
        render(<GitFileReview {...props} reviewedFiles={new Set(['docs/README.md'])} onToggleReviewed={onToggle} />); open('src/z.ts');
        expect(screen.getAllByTestId('git-review-toolbar')).toHaveLength(1);
        const trigger = screen.getByRole('button', { name: /^File review: \d\/4, 1 of 4 reviewed$/ });
        expect(toolbar().contains(trigger)).toBe(true);
        expect(toolbar().contains(screen.getByRole('button', { name: 'Files · 4' }))).toBe(true);
        expect(toolbar().contains(screen.getByTestId('git-review-file-index'))).toBe(true);
        // Infrequent controls stay out of the row until the dropdown opens.
        for (const name of ['Overview', 'Previous file', 'Next file', 'Mark viewed']) expect(screen.queryByRole('button', { name, exact: true })).toBeNull();
        expect(trigger.getAttribute('aria-expanded')).toBe('false');
        for (const name of ['Overview', 'Previous file', 'Next file', 'Mark viewed']) {
            expect(toolbar().contains(fileControl(name))).toBe(false);
        }
        expect(trigger.getAttribute('aria-expanded')).toBe('true');
        expect(trigger.getAttribute('aria-controls')).toBe(screen.getByRole('dialog', { name: 'File review' }).id);
        expect(screen.getByTestId('git-review-file-index').textContent).toMatch(/^\d\/4$/);
        expect(screen.getByTestId('git-review-change-stats').getAttribute('title')).toBe('Modified · 4 additions, 2 deletions');
        expect(screen.getByTestId('git-review-reviewed-count').textContent).toBe('1/4 reviewed');
        expect(screen.getByTestId('git-review-progress-line').firstElementChild!.getAttribute('style')).toContain('width: 25%');
        fireEvent.click(fileControl('Mark viewed'));
        expect(onToggle).toHaveBeenCalledWith('src/z.ts');
        expect(screen.getByTestId('focused-diff').textContent).toContain('test/a.test.ts');
    });
    it('steps files with previous/next and disables at the ends', () => {
        render(<GitFileReview {...props} />);
        const prev = fileControl('Previous file');
        expect(prev).toHaveProperty('disabled', true);
        fireEvent.click(fileControl('Next file'));
        expect(screen.getByTestId('git-review-file-index').textContent).toBe('2/4');
        expect(prev).toHaveProperty('disabled', false);
        fireEvent.click(fileControl('Overview'));
        expect(screen.getByTestId('git-review-file-index').textContent).toBe('4 files');
        expect(screen.queryByTestId('git-review-change-stats')).toBeNull();
    });
    it('renders context identity, classify, actions, overflow-only items and below content', () => {
        const action = vi.fn(); const menuOnly = vi.fn();
        const title = 'feat: '.padEnd(400, 'very long commit subject ');
        render(<GitFileReview {...props} header={{
            identity: <button type="button" className="git-review-title" title={title}>{title}</button>,
            classify: <button type="button">Classify</button>,
            actions: [{ id: 'chat', label: 'Toggle AI chat', icon: <svg aria-hidden="true" />, onClick: action, pressed: false, count: 3, testId: 'chat' }],
            menuActions: [{ id: 'copy', label: 'Copy full SHA', icon: null, onClick: menuOnly, testId: 'copy' }],
            below: <div data-testid="below">details</div>,
        }} />);
        expect(toolbar().contains(screen.getByRole('button', { name: title }))).toBe(true);
        expect(toolbar().firstElementChild!.className).toBe('git-review-identity');
        const classify = screen.getByRole('button', { name: 'Classify', exact: true });
        const fileTrigger = screen.getByTestId('git-review-file-menu-trigger');
        const chat = screen.getByRole('button', { name: 'Toggle AI chat' });
        expect(fileTrigger.compareDocumentPosition(classify) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(classify.compareDocumentPosition(chat) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Toggle AI chat' }).textContent).toBe('3');
        expect(toolbar().contains(screen.getByTestId('below'))).toBe(false);
        const more = screen.getByRole('button', { name: 'More review actions' });
        // Overflow-only items keep the trigger visible in wide panes.
        expect(more.className).not.toContain('git-review-collapsible');
        fireEvent.click(more);
        expect(screen.getByTestId('chat-menu-item').className).toContain('git-review-collapsible');
        expect(screen.getByTestId('copy-menu-item').className).not.toContain('git-review-collapsible');
        fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowDown' });
        expect(document.activeElement).toBe(screen.getByTestId('copy-menu-item'));
        fireEvent.click(screen.getByTestId('copy-menu-item'));
        expect(menuOnly).toHaveBeenCalledOnce();
        expect(screen.queryByRole('menu')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Toggle AI chat' }));
        expect(action).toHaveBeenCalledOnce();
    });
    it('keeps the toolbar and header while files load, without viewed controls', () => {
        render(<GitFileReview {...props} files={[]} loading header={{ identity: <span>Commit</span> }} />);
        expect(toolbar().textContent).toContain('Commit');
        const panel = fileMenu();
        expect(within(panel).queryByRole('button', { name: 'Mark viewed' })).toBeNull();
        expect(screen.queryByTestId('git-review-reviewed-count')).toBeNull();
        expect(screen.queryByTestId('git-review-more')).toBeNull();
    });
    it('opens the file dropdown by keyboard, keeps it open while stepping files and closes on Escape or outside click', () => {
        const onToggle = vi.fn();
        render(<GitFileReview {...props} onToggleReviewed={onToggle} />);
        const trigger = screen.getByTestId('git-review-file-menu-trigger');
        trigger.focus();
        fireEvent.click(trigger);
        const panel = screen.getByRole('dialog', { name: 'File review' });
        // Previous is disabled on the first file, so focus lands on the first enabled control.
        expect(document.activeElement).toBe(within(panel).getByRole('button', { name: 'Overview' }));
        expect(document.body.contains(panel) && !screen.getByTestId('git-file-review').contains(panel)).toBe(true);
        fireEvent.click(within(panel).getByRole('button', { name: 'Next file' }));
        fireEvent.click(within(panel).getByRole('button', { name: 'Next file' }));
        expect(screen.getByTestId('git-review-file-index').textContent).toBe('3/4');
        fireEvent.click(within(panel).getByRole('button', { name: 'Mark viewed' }));
        expect(onToggle).toHaveBeenCalledOnce();
        expect(screen.getByRole('dialog', { name: 'File review' })).toBe(panel);
        fireEvent.keyDown(panel, { key: 'Escape' });
        expect(screen.queryByRole('dialog', { name: 'File review' })).toBeNull();
        expect(document.activeElement).toBe(trigger);
        expect(trigger.getAttribute('aria-expanded')).toBe('false');
        fireEvent.click(trigger);
        fireEvent.mouseDown(within(screen.getByRole('dialog', { name: 'File review' })).getByRole('button', { name: 'Overview' }));
        expect(screen.getByRole('dialog', { name: 'File review' })).toBeTruthy();
        fireEvent.mouseDown(document.body);
        expect(screen.queryByRole('dialog', { name: 'File review' })).toBeNull();
    });
    it('portals overflow outside a narrow clipped review and keeps it inside the viewport', () => {
        const action = vi.fn();
        const outside = vi.fn();
        let anchor = { right: window.innerWidth - 2, bottom: window.innerHeight - 2 };
        const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
            if (this.classList.contains('git-review-menu')) return { width: 200, height: 180 } as DOMRect;
            if (this.classList.contains('git-file-review')) return { width: 60, left: anchor.right - 60 } as DOMRect;
            return anchor as DOMRect;
        });
        document.addEventListener('mousedown', outside);
        try {
            const view = render(<GitFileReview {...props} header={{ actions: [
                { id: 'chat', label: 'Toggle AI chat', icon: null, onClick: action, pressed: true, testId: 'chat' },
            ] }} />);
            const more = screen.getByTestId('git-review-more');
            fireEvent.click(more);
            const menu = screen.getByRole('menu', { name: 'More review actions' });
            expect(view.container.contains(menu)).toBe(false);
            expect(menu.parentElement!.parentElement).toBe(document.body);
            expect(menu.parentElement!.style.width).toBe('60px');
            expect(menu.parentElement!.classList.contains('git-file-review')).toBe(true);
            expect(menu.style.left).toBe(`${window.innerWidth - 208}px`);
            expect(menu.style.top).toBe(`${window.innerHeight - 188}px`);
            anchor = { right: 750, bottom: 100 };
            fireEvent.scroll(window);
            expect(menu.style.left).toBe('550px');
            expect(menu.style.top).toBe('104px');
            const item = within(menu).getByRole('menuitemcheckbox', { name: 'Toggle AI chat' });
            fireEvent.mouseDown(item);
            expect(outside).not.toHaveBeenCalled();
            fireEvent.click(item);
            expect(action).toHaveBeenCalledOnce();
            expect(screen.queryByRole('menu')).toBeNull();
            expect(document.activeElement).toBe(more);
        } finally {
            document.removeEventListener('mousedown', outside);
            bounds.mockRestore();
        }
    });
    it('defines a 34px nonwrapping row with container-driven compaction tiers', () => {
        const css = readFileSync(join(__dirname, '../../../../src/server/spa/client/react/features/git/diff/git-file-review.css'), 'utf8');
        expect(css).toMatch(/\.git-review-tools\{[^}]*flex-wrap:nowrap[^}]*height:34px/);
        expect(css).toContain('@container git-review (min-width:900px){.git-review-collapsible{display:none!important}}');
        expect(css).toContain('@container git-review (max-width:899px){.git-review-wide{display:none!important}}');
        expect(css).toContain('@container git-review (max-width:599px){.git-review-md{display:none!important}}');
        expect(css).toContain('@container git-review (max-width:479px){.git-review-label-sm{display:none!important}}');
    });
});

describe('resizable changed-files separator', () => {
    let resizeObservers: Array<(width: number) => void> = [];
    beforeEach(() => {
        localStorage.clear(); resizeObservers = [];
        vi.stubGlobal('ResizeObserver', class {
            constructor(private cb: ResizeObserverCallback) {}
            observe() { resizeObservers.push(width => act(() => this.cb([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver))); }
            disconnect() {}
        });
    });
    afterEach(() => vi.unstubAllGlobals());
    const separator = () => screen.getByRole('separator', { name: 'Resize changed files list' });
    const navWidth = () => (screen.getByTestId('git-file-review').querySelector('.git-review-body') as HTMLElement).style.getPropertyValue('--git-review-nav-width');

    it('sits between the file list and the diff with an accessible default width', () => {
        render(<GitFileReview {...props} />);
        const sep = separator();
        expect(sep.previousElementSibling).toBe(nav());
        expect(sep.nextElementSibling?.getAttribute('aria-label')).toBe('Focused file diff');
        expect(sep.getAttribute('aria-orientation')).toBe('vertical');
        expect(sep.getAttribute('aria-controls')).toBe(nav().id);
        expect(sep.tabIndex).toBe(0);
        expect(sep.getAttribute('aria-valuenow')).toBe('262');
        expect(navWidth()).toBe('262px');
    });
    it('resizes by keyboard within bounds, persists, and keeps the selected diff mounted', () => {
        render(<GitFileReview {...props} />); open('src/z.ts');
        const mounts = panel.mock.calls.length;
        fireEvent.keyDown(separator(), { key: 'ArrowRight' });
        expect(navWidth()).toBe('278px');
        fireEvent.keyDown(separator(), { key: 'ArrowLeft', shiftKey: true });
        expect(navWidth()).toBe('214px');
        fireEvent.keyDown(separator(), { key: 'Home' });
        expect(navWidth()).toBe('180px');
        fireEvent.keyDown(separator(), { key: 'ArrowLeft' });
        expect(navWidth()).toBe('180px');
        fireEvent.keyDown(separator(), { key: 'End' });
        expect(navWidth()).toBe('560px');
        expect(localStorage.getItem(NAV_WIDTH_STORAGE_KEY)).toBe('560');
        expect(screen.getByTestId('focused-diff').textContent).toContain('src/z.ts');
        expect(panel.mock.calls.slice(mounts).every(([p]) => p.filePath === 'src/z.ts')).toBe(true);
        fireEvent.doubleClick(separator());
        expect(navWidth()).toBe('262px');
    });
    it('resizes by mouse drag', () => {
        render(<GitFileReview {...props} />);
        fireEvent.mouseDown(separator(), { clientX: 262 });
        expect(separator().className).toContain('dragging');
        fireEvent.mouseMove(document, { clientX: 362 });
        fireEvent.mouseUp(document);
        expect(navWidth()).toBe('362px');
        expect(localStorage.getItem(NAV_WIDTH_STORAGE_KEY)).toBe('362');
    });
    it('caps the list so the diff keeps room, and restores the preference when the container widens', () => {
        localStorage.setItem(NAV_WIDTH_STORAGE_KEY, '500');
        render(<GitFileReview {...props} />);
        expect(navWidth()).toBe('500px');
        resizeObservers.forEach(fire => fire(720));
        expect(navWidth()).toBe('400px');
        expect(separator().getAttribute('aria-valuemax')).toBe('400');
        fireEvent.keyDown(separator(), { key: 'ArrowRight' });
        expect(navWidth()).toBe('400px');
        resizeObservers.forEach(fire => fire(300));
        expect(navWidth()).toBe('180px');
        expect(localStorage.getItem(NAV_WIDTH_STORAGE_KEY)).toBe('500');
        resizeObservers.forEach(fire => fire(1400));
        expect(navWidth()).toBe('500px');
    });
    it('ignores a corrupt stored width and hides the separator in the narrow drawer tier', () => {
        localStorage.setItem(NAV_WIDTH_STORAGE_KEY, 'wide');
        render(<GitFileReview {...props} />);
        expect(navWidth()).toBe('262px');
        const css = readFileSync(join(__dirname, '../../../../src/server/spa/client/react/features/git/diff/git-file-review.css'), 'utf8');
        expect(css).toContain('.git-review-nav{width:var(--git-review-nav-width,262px)');
        expect(css).toMatch(/\.git-review-resizer\{[^}]*cursor:col-resize/);
        expect(css).toContain('@container git-review (max-width:700px){.git-review-nav,.git-review-resizer{display:none}');
    });
});

describe('review metadata model', () => {
    it('classifies portable paths and groups root files', () => {
        expect(reviewFileKind('packages/x/spec/example.ts')).toBe('tests');
        expect(reviewFileKind('a/b.spec.ts')).toBe('tests');
        expect(reviewFileKind('README.md')).toBe('docs');
        expect(reviewFileKind('src/a.ts')).toBe('source');
        expect(groupReviewFiles([{ path: 'z.ts', status: 'M' }])[0].directory).toBe('.');
    });
    it('finds the shared folder by whole segments and keeps one segment per header', () => {
        expect(commonReviewDirectory(['a/b/c', 'a/b/d/e'])).toBe('a/b');
        expect(commonReviewDirectory(['a/bc', 'a/bd'])).toBe('a');
        expect(commonReviewDirectory(['a/b', 'a/b/c'])).toBe('a');
        expect(commonReviewDirectory(['a/b/c'])).toBe('a/b');
        expect(commonReviewDirectory(['.', 'a/b'])).toBe('');
        expect(commonReviewDirectory(['src', 'test'])).toBe('');
        expect(commonReviewDirectory([])).toBe('');
    });
    it('preserves rename/deletion metadata and does not mutate input ordering', () => {
        const before = files.map(file => file.path);
        expect(filterReviewFiles(files, '', 'all', 'R', false, new Set())[0]).toBe(files[1]);
        expect(filterReviewFiles(files, '', 'docs', 'D', false, new Set())[0]).toBe(files[3]);
        groupReviewFiles(files);
        expect(files.map(file => file.path)).toEqual(before);
    });
});
