import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseDocumentId } from '@plusplusoneplusplus/coc-api';
import { buildCanvasReference, THREAD_RESULT_PREFIX } from '@plusplusoneplusplus/coc-shared/coc';
import { CanvasEmbed } from '../../../src/react/shared/CanvasEmbed';
import { MarkdownView } from '../../../src/react/shared/MarkdownView';
import { chatMarkdownToHtml } from '../../../src/react/features/chat/conversation/markdownHtml';
import { ReportedCanvasOwnersContext, reportedCanvasOwners } from '../../../src/react/shared/reportedCanvasOwners';
import { publishDashboardTopology } from '../../../src/react/shared/dashboard-discovery/topology';
import { recordAnswer } from '../../helpers/canvas-rpc';
import { rpcError, rpcFetch } from '../../helpers/rpc-fetch';

vi.mock('@excalidraw/excalidraw', () => ({ Excalidraw: () => null, restoreElements: (elements: unknown) => elements }));

const owner = { serverIdentity: 'source-identity', workspaceId: 'sandbox-source', processId: 'queue_source' };
const reference = buildCanvasReference({ canvasId: 'recovery', artifact: true, owner });
const receipt = `thread-report-${'a'.repeat(64)}`;
const sourceUrl = 'http://localhost:7123';

function topology(online = true, local = false) {
    publishDashboardTopology(null, [], local ? owner.serverIdentity : 'parent-identity', local ? [] : [{
        serverId: 'source-alias', serverIdentity: owner.serverIdentity, serverLabel: 'Source',
        baseUrl: sourceUrl, online, workspaces: [], groupWorkspaces: [], gitInfo: {},
    }]);
}

function report(summary = 'Recovery: artifact://recovery', thread = owner) {
    return { role: 'user', relayRequestId: receipt, content: `${THREAD_RESULT_PREFIX}\n${JSON.stringify({
        summary, thread: { ...thread, threadId: 'thread-source' },
    })}` };
}

function serve(options: { identity?: string; missing?: boolean; processId?: string } = {}) {
    const fetch = rpcFetch({
        'ServerService/GetServer': () => ({ server: { identity: options.identity ?? owner.serverIdentity } }),
        'FileService/GetFile': req => {
            expect(parseDocumentId(req.path)).toEqual({ kind: 'artifact', workspaceId: owner.workspaceId, artifactId: 'recovery' });
            if (options.missing) throw rpcError('not_found', `document ${req.path} not found`);
            return recordAnswer({ id: 'recovery', workspaceId: owner.workspaceId, title: 'Recovery report', type: 'markdown',
                processId: options.processId ?? owner.processId, content: '# Retained source report', revision: 4 });
        },
    });
    vi.stubGlobal('fetch', fetch);
    return fetch;
}

beforeEach(() => topology());
afterEach(() => {
    cleanup();
    publishDashboardTopology(null, []);
    vi.unstubAllGlobals();
});

describe('reported artifact ownership', () => {
    it.each(['bare', 'markdown'] as const)('loads a %s qualified marker from a remote host without a registered sandbox workspace', async kind => {
        const fetch = serve();
        const text = kind === 'bare' ? reference : `[Recovery](${reference})`;
        render(<MarkdownView html={chatMarkdownToHtml(text, 'group-parent', { canvasEmbedEnabled: true })} />);
        await screen.findByText('# Retained source report');
        expect(fetch.calls.filter(c => c.method === 'FileService/GetFile')).toHaveLength(1);
        expect(fetch.calls.every(c => c.url.startsWith(sourceUrl))).toBe(true);
    });

    it('recovers bare links in existing parent replies from persisted report receipts, including reload', async () => {
        const fetch = serve();
        const turns = [report()];
        const tree = () => <ReportedCanvasOwnersContext.Provider value={reportedCanvasOwners(JSON.parse(JSON.stringify(turns)))}>
            <CanvasEmbed workspaceId="group-parent" canvasId="recovery" />
        </ReportedCanvasOwnersContext.Provider>;
        const view = render(tree());
        await screen.findByText('# Retained source report');
        view.unmount();
        render(tree());
        await screen.findByText('# Retained source report');
        await waitFor(() => expect(fetch.calls.filter(c => c.method === 'FileService/GetFile')).toHaveLength(2));
        expect(fetch.calls.every(c => c.url.startsWith(sourceUrl))).toBe(true);
    });

    it('uses the explicit local source even when the parent is a different workspace', async () => {
        topology(true, true);
        const fetch = serve();
        render(<CanvasEmbed workspaceId="group-parent" canvasId="recovery" reference={reference} />);
        await screen.findByText('# Retained source report');
        expect(fetch.calls.every(c => !c.url.startsWith(sourceUrl))).toBe(true);
    });

    it('reports an absent source honestly, without reading a same-id record elsewhere or showing a cached success', async () => {
        const fetch = serve({ missing: true });
        render(<CanvasEmbed workspaceId="group-parent" canvasId="recovery" reference={reference} />);
        expect((await screen.findByTestId('canvas-embed-error')).textContent).toContain('deleted or its thread purged');
        expect(screen.queryByText('# Retained source report')).toBeNull();
        expect(fetch.calls.filter(c => c.method === 'FileService/GetFile')).toHaveLength(1);
        expect(fetch.calls.every(c => c.url.startsWith(sourceUrl))).toBe(true);
    });

    it('refuses an endpoint whose observed identity changed before reading any document', async () => {
        const fetch = serve({ identity: 'replacement-identity' });
        render(<CanvasEmbed workspaceId="group-parent" canvasId="recovery" reference={reference} />);
        expect((await screen.findByTestId('canvas-embed-error')).textContent).toContain('identity changed');
        expect(fetch.calls.map(c => c.method)).toEqual(['ServerService/GetServer']);
    });

    it('rechecks identity after the document read, before displaying replacement-server content', async () => {
        let reads = 0;
        const fetch = rpcFetch({
            'ServerService/GetServer': () => ({ server: { identity: ++reads === 1 ? owner.serverIdentity : 'replacement' } }),
            'FileService/GetFile': () => recordAnswer({ id: 'recovery', workspaceId: owner.workspaceId,
                processId: owner.processId, content: 'Must not display replacement content' }),
        });
        vi.stubGlobal('fetch', fetch);
        render(<CanvasEmbed workspaceId="group-parent" canvasId="recovery" reference={reference} />);
        expect((await screen.findByTestId('canvas-embed-error')).textContent).toContain('identity changed');
        expect(screen.queryByText('Must not display replacement content')).toBeNull();
    });

    it('does not use the local client while the remote owner is offline or unknown', async () => {
        topology(false);
        const fetch = serve();
        const view = render(<CanvasEmbed workspaceId="group-parent" canvasId="recovery" reference={reference} />);
        expect((await screen.findByTestId('canvas-embed-error')).textContent).toContain('source server unavailable');
        expect(fetch.calls).toEqual([]);
        view.unmount();
        publishDashboardTopology(null, [], 'parent-identity');
        render(<CanvasEmbed workspaceId="group-parent" canvasId="recovery" reference={reference} />);
        expect((await screen.findByTestId('canvas-embed-error')).textContent).toContain('source server unavailable');
        expect(fetch.calls).toEqual([]);
    });

    it('refuses a record belonging to another chat in the same workspace', async () => {
        serve({ processId: 'other-chat' });
        render(<CanvasEmbed workspaceId="group-parent" canvasId="recovery" reference={reference} />);
        expect((await screen.findByTestId('canvas-embed-error')).textContent).toContain('does not belong');
        expect(screen.queryByText('# Retained source report')).toBeNull();
    });

    it('ignores report-shaped user content without a server receipt and rejects ambiguous owners', () => {
        expect(reportedCanvasOwners([{ ...report(), relayRequestId: undefined }]).size).toBe(0);
        expect(reportedCanvasOwners([{ ...report(), role: 'assistant' }]).size).toBe(0);
        const conflicting = report('artifact://recovery', { ...owner, workspaceId: 'sandbox-other' });
        const owners = reportedCanvasOwners([report(), conflicting]);
        render(<ReportedCanvasOwnersContext.Provider value={owners}><CanvasEmbed workspaceId="group-parent" canvasId="recovery" /></ReportedCanvasOwnersContext.Provider>);
        expect(screen.getByTestId('canvas-embed-error').textContent).toContain('multiple possible owners');
        expect(reportedCanvasOwners([report()], ['recovery']).get('recovery')).toBeNull();
    });

    it('recovers each entry in a persisted batch and preserves ambiguity', () => {
        const first = JSON.parse(report().content.slice(THREAD_RESULT_PREFIX.length));
        const second = { ...first, summary: 'canvas://query' };
        const turns = [{ role: 'user', relayRequestId: receipt,
            content: `${THREAD_RESULT_PREFIX}\n${JSON.stringify({ results: [first, second] })}` }];
        expect([...reportedCanvasOwners(turns)]).toEqual([['recovery', owner], ['query', owner]]);
        expect(reportedCanvasOwners([report(reference)]).get('recovery')).toEqual(owner);
    });
});
