// @vitest-environment jsdom
/**
 * A chat Mermaid diagram offers "Open in panel" only when the unified right
 * panel shows that chat, and the click files a temporary diagram tab there.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { chatMarkdownToHtml } from '../../src/react/features/chat/conversation/markdownHtml';
import { ChatRenderContextProvider } from '../../src/react/features/chat/conversation/ChatRenderContext';
import { MarkdownView } from '../../src/react/shared/MarkdownView';
import { UnifiedPanelHostProvider } from '../../src/react/features/repo-detail/unified-right-panel/unifiedPanelHost';
import { clearUnifiedPanelState, readUnifiedPanelState } from '../../src/react/features/repo-detail/unified-right-panel/unifiedPanelStore';
import { clearPasteSnapshots, readPasteSnapshot } from '../../src/react/features/repo-detail/unified-right-panel/unifiedPasteTabs';

const SOURCE = 'graph TD\n  A --> B';
const HTML = chatMarkdownToHtml('```mermaid\n' + SOURCE + '\n```');

function mount(panelChatId: string | null) {
    return render(
        <UnifiedPanelHostProvider host={{ workspaceId: 'panel-ws', chatId: panelChatId }}>
            <ChatRenderContextProvider value={{ wsId: 'member-ws', chatId: 'chat-1' }}>
                <MarkdownView html={HTML} />
            </ChatRenderContextProvider>
        </UnifiedPanelHostProvider>,
    );
}

async function openButton(container: HTMLElement): Promise<HTMLButtonElement> {
    await waitFor(() => expect(container.querySelector('.mermaid-container[data-mermaid-ready]')).toBeTruthy());
    return container.querySelector('.task-mermaid-open-panel') as HTMLButtonElement;
}

describe('MarkdownView Mermaid "Open in panel"', () => {
    beforeEach(() => {
        localStorage.clear();
        // jsdom has no matchMedia, which the diagram theme asks when the page names no theme.
        document.documentElement.setAttribute('data-theme', 'light');
        (globalThis as any).mermaid = {
            initialize: vi.fn(),
            run: vi.fn(async ({ nodes }: { nodes: NodeListOf<Element> }) => {
                nodes.forEach(node => { node.innerHTML = '<svg viewBox="0 0 400 200"></svg>'; });
            }),
        };
    });
    afterEach(() => {
        cleanup();
        clearUnifiedPanelState();
        clearPasteSnapshots();
        delete (globalThis as any).mermaid;
    });

    it('opens the diagram as a temporary tab in the panel showing this chat', async () => {
        const { container } = mount('chat-1');
        const button = await openButton(container);
        expect(button.hidden).toBe(false);

        button.click();
        const tab = readUnifiedPanelState('panel-ws').chatTabs['chat-1']?.[0];
        expect(tab).toMatchObject({ kind: 'paste', label: 'Mermaid diagram', ownerWorkspaceId: 'member-ws' });
        expect(readPasteSnapshot('panel-ws', tab!.resourceId)).toBe(SOURCE);
        expect(readUnifiedPanelState('panel-ws').activeByScope['chat-1']).toBe(tab!.id);
    });

    it('hides the action when the panel shows another chat', async () => {
        const { container } = mount('chat-2');
        expect((await openButton(container)).hidden).toBe(true);
    });
});
