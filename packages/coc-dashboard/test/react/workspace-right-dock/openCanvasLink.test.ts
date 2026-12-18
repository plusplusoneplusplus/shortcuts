/**
 * A clicked `canvas://<id>` link (markdown viewer, Notes) opens the same tab
 * the inline embed's "Open in panel" files, and declines without a chat.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CANVAS_LINK_NO_CHAT_MESSAGE, openCanvasLink } from '../../../src/react/features/repo-detail/unified-right-panel/openCanvasLink';
import { canvasEmbedTabInput } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedCanvasEmbeds';
import { readUnifiedPanelState } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelStore';
import { visibleTabs } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelTabsModel';
import { publishDashboardTopology } from '../../../src/react/shared/dashboard-discovery/topology';

const tabsOf = (ws: string) => visibleTabs(readUnifiedPanelState(ws), 'chat-A');

const WORKSPACES = [{ id: 'member-1', name: 'member-repo' }];

beforeEach(() => localStorage.clear());
afterEach(() => publishDashboardTopology(null, []));

describe('openCanvasLink', () => {
    it('persists the source sandbox route, rather than inheriting the parent project or its members', () => {
        publishDashboardTopology(null, [], 'parent', [{
            serverId: 'source-alias', serverIdentity: 'source-identity', serverLabel: 'Source',
            baseUrl: 'http://localhost:7123', online: true, workspaces: [], groupWorkspaces: [], gitInfo: {},
        }]);
        const owner = { serverIdentity: 'source-identity', workspaceId: 'sandbox-source', processId: 'queue_source' };
        expect(openCanvasLink({ canvasId: 'report', artifact: true, owner, ownerWorkspaceId: 'member-1',
            host: { workspaceId: 'group-parent', chatId: 'chat-A' } })).toEqual({ ok: true });
        const saved = readUnifiedPanelState('group-parent');
        expect(visibleTabs(JSON.parse(JSON.stringify(saved)), 'chat-A')[0]).toMatchObject({
            ownerWorkspaceId: 'sandbox-source', ownerRoutingRef: 'remote:source-alias:sandbox-source',
            browserUrl: 'coc://artifact/report', browserChatId: 'chat-A',
        });
    });

    it('pins a page-origin source explicitly, even when opened from a remote project panel', () => {
        publishDashboardTopology(null, [], 'source-identity');
        const owner = { serverIdentity: 'source-identity', workspaceId: 'sandbox-source', processId: 'queue_source' };
        openCanvasLink({ canvasId: 'report', artifact: true, owner, ownerWorkspaceId: 'remote:other:group-parent',
            host: { workspaceId: 'remote:other:group-parent', chatId: 'chat-A' } });
        expect(tabsOf('remote:other:group-parent')[0]).toMatchObject({ ownerWorkspaceId: 'sandbox-source', ownerRoutingRef: null });
    });

    it('does not open a same-id record in the parent when the source owner is unavailable', () => {
        publishDashboardTopology(null, [], 'parent');
        const owner = { serverIdentity: 'absent-source', workspaceId: 'sandbox-source', processId: 'queue_source' };
        expect(openCanvasLink({ canvasId: 'report', owner, ownerWorkspaceId: 'group-parent',
            host: { workspaceId: 'group-parent', chatId: 'chat-A' } })).toMatchObject({ ok: false, reason: expect.stringContaining('source server unavailable') });
        expect(tabsOf('group-parent')).toEqual([]);
    });

    it('opens the same tab as the inline embed', () => {
        const host = { workspaceId: 'ws-1', chatId: 'chat-A' };
        expect(openCanvasLink({ canvasId: 'c1', ownerWorkspaceId: 'ws-1', host })).toEqual({ ok: true });
        const tabs = tabsOf('ws-1');
        expect(tabs).toHaveLength(1);
        const expected = canvasEmbedTabInput({ canvasId: 'c1', ownerWorkspaceId: 'ws-1', scopeWorkspaceId: 'ws-1', chatId: 'chat-A' })!;
        expect(tabs[0]).toMatchObject({ resourceId: expected.resourceId, browserUrl: 'coc://canvas/c1', ownerWorkspaceId: 'ws-1' });
    });

    it('keeps the member clone as owner inside a group scope', () => {
        const host = { workspaceId: 'group-1', chatId: 'chat-A' };
        openCanvasLink({ canvasId: 'c1', ownerWorkspaceId: 'member-1', host, workspaces: WORKSPACES });
        expect(tabsOf('group-1')[0]).toMatchObject({
            ownerWorkspaceId: 'member-1', repoLabel: 'member-repo',
        });
    });

    it('declines with no panel host', () => {
        expect(openCanvasLink({ canvasId: 'c1', ownerWorkspaceId: 'ws-1', host: null }))
            .toEqual({ ok: false, reason: CANVAS_LINK_NO_CHAT_MESSAGE });
    });

    it('declines when the panel shows no chat', () => {
        const host = { workspaceId: 'ws-1', chatId: null };
        expect(openCanvasLink({ canvasId: 'c1', ownerWorkspaceId: 'ws-1', host }).ok).toBe(false);
        expect(tabsOf('ws-1')).toHaveLength(0);
    });
});
