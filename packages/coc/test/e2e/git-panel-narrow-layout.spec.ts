import { test, expect } from '@playwright/test';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';

// Exercise the actual panel and diff in Chromium with a fixture Git navigator and client.
let script: string;
let css: string;

test.beforeAll(async () => {
    const result = await build({
        stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
            import React, { useContext, useState } from 'react';
            import { createRoot } from 'react-dom/client';
            import { createPortal } from 'react-dom';
            import { UnifiedRightPanel } from '../coc-dashboard/src/react/features/repo-detail/unified-right-panel/UnifiedRightPanel';
            import { GitNavigatorOpenDetailContext } from '../coc-dashboard/src/react/features/repo-detail/unified-right-panel/gitNavigatorContext';
            import { openPanelWorkspaceResource } from '../coc-dashboard/src/react/features/repo-detail/unified-right-panel/unifiedPanelWorkspaceResources';
            import { useUnifiedGitTabHost } from '../coc-dashboard/src/react/features/repo-detail/unified-right-panel/unifiedGitTabHost';
            import { useSplitGitPanel } from '../coc-dashboard/src/react/features/repo-detail/unified-right-panel/useSplitGitPanel';
            import { WorkingTreeAllFilesDiff } from '../coc-dashboard/src/react/features/git/working-tree/WorkingTreeAllFilesDiff';
            import { WorkingTree } from '../coc-dashboard/src/react/features/git/working-tree/WorkingTree';
            window.fixtureChanges = [{ stage: 2, path: 'src/a-very-long-example-file-name-for-review-layout.tsx', oldPath: '', status: 1, additions: 1, deletions: 1, binary: false }];
            window.fixtureClient = { git: {
                getStatus: async () => ({ rootPath: '/repo', operation: '', conflictPaths: [], untrackedTruncated: false, untrackedTotal: 0,
                    changes: window.fixtureChanges }),
                run: async req => { if (req.op.case === 'discardAll') window.fixtureChanges = []; return { success: true, errors: [] }; },
                diff: async req => req.sides
                    ? { head: { content: 'new text', ref: '', exists: true }, base: { content: 'old text', ref: '', exists: true }, binary: false, tooLarge: false, language: '', headMatchesWorkingCopy: false }
                    : { diff: '@@ -1 +1 @@\\n-old\\n+this is a deliberately long line that must remain visible in the diff instead of squeezing the whole panel', truncated: false, totalLines: 0 },
            } };
            const dock = { isOpen: true, toggleOpen() {}, mode: 'explorer', selectMode() {}, target: 'ws', setTarget() {}, targets: [],
                width: 540, maxWidth: 1600, isDragging: false, handleMouseDown() {}, handleTouchStart() {} };
            function Navigator() {
                const open = useContext(GitNavigatorOpenDetailContext);
                const host = useUnifiedGitTabHost('ws');
                return <><button type="button" onClick={open}>Select changed file</button>
                    {host && createPortal(<WorkingTreeAllFilesDiff workspaceId="ws" onFileSelect={() => {}} />, host)}</>;
            }
            function RegressionNavigator() {
                const open = useContext(GitNavigatorOpenDetailContext);
                const split = useSplitGitPanel({ scopeWorkspaceId: 'ws', enabled: true });
                const [refreshKey, setRefreshKey] = useState(0);
                const [showDiff, setShowDiff] = useState(false);
                const selectFile = (filePath, stage) => {
                    setShowDiff(true);
                    split.onViewChange?.({ type: 'working-tree-all', filePath, stage });
                    open?.();
                };
                return <>
                    <button type="button" onClick={() => { setRefreshKey(n => n + 1); split.onViewChange?.({ type: 'working-tree-all' }); }}>Refresh</button>
                    <WorkingTree workspaceId="ws" refreshKey={refreshKey} onFileSelect={selectFile}
                        onRefresh={() => { setRefreshKey(n => n + 1); split.onViewChange?.({ type: 'branch-range' }); }} />
                    <button type="button" onClick={() => split.revealView?.({ type: 'branch-range' })}>Open branch link</button>
                    {split.detailContainer && showDiff && createPortal(<WorkingTreeAllFilesDiff workspaceId="ws" refreshKey={refreshKey}
                        onNavigateToFile={(filePath, stage) => split.onViewChange?.({ type: 'working-tree-all', filePath, stage })} />, split.detailContainer)}
                </>;
            }
            openPanelWorkspaceResource('git', { workspaceId: 'ws', routingRef: null, chatId: null });
            const hostTabs = location.search.includes('threads') ? [{ id: 'threads', label: 'Threads', content: <div>Thread list</div> }] : undefined;
            const navigator = location.search.includes('regression') ? <RegressionNavigator /> : <Navigator />;
            createRoot(document.getElementById('fixture')).render(<UnifiedRightPanel workspaceId="ws" dock={dock} gitNavigator={navigator} hostTabs={hostTabs} />);
        ` },
        bundle: true, write: false, outfile: '/tmp/git-panel-fixture.js',
        jsx: 'automatic', format: 'iife', platform: 'browser',
        plugins: [{ name: 'git-panel-fixture', setup(builder) {
            builder.onLoad({ filter: /[/\\]diffEngineResolution\.ts$/ }, () => ({ loader: 'ts', contents: `
                export const FALLBACK_REASON_PRECEDENCE = []; export const FALLBACK_REASON_MESSAGE = {};
                export const isRetryableFallback = () => false; export const resolveDiffEngineSelection = () => ({ engine: 'legacy', fallback: null });
            ` }));
            builder.onLoad({ filter: /[/\\]features[/\\]git[/\\]gitService\.ts$/ }, () => ({ loader: 'ts', contents: `
                export const gitService = client => client.git; export const runError = (r, fallback = 'Git operation failed') => r.message || fallback;
                export const changeStageOf = stage => ({ staged: 1, unstaged: 2, untracked: 3 })[stage] ?? 0; export const isNotFound = () => false;
            ` }));
            builder.onLoad({ filter: /[/\\]QueueContext\.tsx$/ }, () => ({ loader: 'tsx', contents: `export const useQueue = () => ({ dispatch() {}, state: {} }); export const useQueueOptional = () => null; export const QueueProvider = ({ children }) => children;` }));
            builder.onLoad({ filter: /[/\\]useDiffComments\.ts$/ }, () => ({ loader: 'ts', contents: `export const useDiffComments = () => ({ comments: [], aiLoadingIds: new Set(), aiErrors: new Map(), resolvingIds: new Set(), deletingIds: new Set(), runRelocation() {} });` }));
            builder.onLoad({ filter: /[/\\]react[/\\]api[/\\]comments\.ts$/ }, () => ({ loader: 'ts', contents: `export const commentsApi = () => ({ listAll: async () => [], list: async () => [] });` }));
            builder.onLoad({ filter: /[/\\]cloneRouting\.ts$/ }, () => ({ loader: 'ts', contents: `
                export const useCocClient = () => window.fixtureClient; export const useCloneBaseUrl = () => undefined;
                export const useUnresolvedRemoteServer = () => null; export const useCloneWsUrl = () => path => path;
                export const useResolveCloneBaseUrl = () => () => undefined; export const resolveCloneBaseUrl = () => undefined;
            ` }));
            builder.onLoad({ filter: /[/\\]ExplorerPanel\.tsx$/ }, () => ({ loader: 'tsx', contents: `export const ExplorerPanel = () => <div>Explorer fixture</div>;` }));
        } }],
    });
    script = result.outputFiles.find(file => file.path.endsWith('.js'))!.text;
    css = await readFile('../coc-dashboard/dist/bundle.css', 'utf8') + result.outputFiles.filter(file => file.path.endsWith('.css')).map(file => file.text).join('\n');
});

for (const viewport of [1100, 1440, 1920]) {
    test(`Git tab uses its full width at ${viewport}px`, async ({ page }, testInfo) => {
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.setViewportSize({ width: viewport, height: 900 });
        await page.route('http://git-panel.test/**', route => route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' }));
        await page.goto('http://git-panel.test/');
        await page.setContent('<html><body><div id="fixture" style="position:absolute;right:0;top:0;width:548px;height:900px"></div></body></html>');
        await page.addStyleTag({ content: '*{box-sizing:border-box}body{margin:0}button,input,select{background:transparent;color:inherit;border:0}' + css });
        await page.addScriptTag({ content: script });
        await expect(page.getByText('Explorer fixture')).toBeHidden();
        await page.getByRole('button', { name: 'Select changed file' }).click();
        await expect(page.getByRole('button', { name: 'Back to changes' })).toBeVisible();
        await expect(page.getByTestId('working-tree-file-diff-content')).toContainText('deliberately long line');
        expect((await page.getByTestId('working-tree-file-diff').boundingBox())!.width).toBeGreaterThan(500);
        await page.screenshot({ path: testInfo.outputPath(`git-panel-${viewport}.png`) });
        await page.getByRole('button', { name: 'Back to changes' }).click();
        await expect(page.getByRole('button', { name: 'Select changed file' })).toBeVisible();
        expect(errors).toEqual([]);
    });
}

test('automatic Git view changes keep the narrow list visible', async ({ page }) => {
    await page.setViewportSize({ width: 1900, height: 900 });
    await page.route('http://git-panel.test/**', route => route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' }));
    await page.goto('http://git-panel.test/?regression=1');
    await page.setContent('<html><body><div id="fixture" style="position:absolute;right:0;top:0;width:548px;height:900px"></div></body></html>');
    await page.addStyleTag({ content: '*{box-sizing:border-box}body{margin:0}button,input,select{background:transparent;color:inherit;border:0}' + css });
    await page.addScriptTag({ content: script });
    const navigator = page.getByTestId('unified-panel-git-navigator');
    const file = navigator.getByText('a-very-long-example-file-name-for-review-layout.tsx');
    const back = page.getByRole('button', { name: 'Back to changes' });
    await file.click();
    await expect(back).toBeVisible();
    await expect(page.getByTestId('working-tree-file-diff-content')).toBeVisible();
    await back.click();
    await page.evaluate(() => {
        (window as Window & { fixtureChanges: object[] }).fixtureChanges.push({ stage: 2, path: 'b.txt', oldPath: '', status: 1, additions: 1, deletions: 0, binary: false });
    });
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(navigator.getByText('b.txt')).toBeVisible();
    await expect(file).toBeVisible();
    await expect(back).toBeHidden();
    await page.getByTestId('working-tree-discard-all').click();
    await page.getByTestId('git-discard-confirm-btn').click();
    await expect(navigator.getByText('b.txt')).toHaveCount(0);
    await expect(navigator).toBeVisible();
    await expect(back).toBeHidden();
    await page.getByRole('button', { name: 'Open branch link' }).click();
    await expect(back).toBeVisible();
});

test('Explorer opens from the menu when Threads covers Git', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.route('http://git-panel.test/**', route => route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' }));
    await page.goto('http://git-panel.test/?threads=1');
    await page.setContent('<html><body><div id="fixture" style="position:absolute;right:0;top:0;width:548px;height:900px"></div></body></html>');
    await page.addStyleTag({ content: '*{box-sizing:border-box}body{margin:0}button,input,select{background:transparent;color:inherit;border:0}' + css });
    await page.addScriptTag({ content: script });
    await page.getByRole('tab', { name: 'Git' }).click();
    await page.getByRole('tab', { name: 'Threads' }).click();
    await page.getByTestId('unified-panel-open-menu').click();
    await page.getByTestId('unified-panel-open-explorer').click();
    await expect(page.getByTestId('unified-panel-tree')).toBeVisible();
    await expect(page.getByText('Explorer fixture')).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('git-explorer-1440.png') });
});
