import { NotesView } from '../../notes/NotesView';
import { TerminalView, type TerminalSessionSummary } from '../../terminal/TerminalView';
import { WorkspaceSettingsSlot } from '../../repo-settings/WorkspaceSettingsHost';
import { UnifiedCanvasTab } from './UnifiedCanvasTab';
import { UnifiedAutomationTab } from './UnifiedAutomationTab';
import { useChatAutomationView } from './useChatAutomation';
import { UnifiedGitTab } from './UnifiedGitTab';
import { RalphWorkflowPaneContainer } from '../../chat/RalphWorkflowPaneContainer';
import { dispatchRalphIterationSelect } from '../../chat/ralphIterationSelect';
import type { CocPage } from './unifiedPanelAddresses';

/**
 * The body of a `coc://` page inside a web tab. Each page reuses an existing
 * view; nothing here is re-implemented.
 */
export function UnifiedCocPage({ page, active, terminalOpenRequest, reloadNonce = 0, onTerminalSessionsChange, onClose, onDirtyChange, onRegisterSave, onCanvasTitle, notePath = null, onNotesSelectionChange, selectedChatId = null }: {
    page: CocPage;
    active: boolean;
    /** Bumped on each navigation to `coc://terminal`, as the "+" menu does. */
    terminalOpenRequest: number;
    /** Toolbar reload. Settings rebuilds its form; Canvas re-reads; Git refreshes its detail's repo. */
    reloadNonce?: number;
    /** Live terminal sessions, so the panel can confirm before a close kills them. */
    onTerminalSessionsChange?: (sessions: readonly TerminalSessionSummary[]) => void;
    /** Canvas and Ralph page close; canvas dirty mark and flush. All owned by the web tab. */
    onClose?: () => void;
    onDirtyChange?: (isDirty: boolean) => void;
    onRegisterSave?: (save: (() => Promise<boolean>) | null) => void;
    onCanvasTitle?: (title: string) => void;
    /** The note a `coc://notes/…` address currently shows. */
    notePath?: string | null;
    onNotesSelectionChange?: (notePath: string | null) => void;
    /** The chat the main pane shows; a Ralph page highlights its iteration. */
    selectedChatId?: string | null;
}) {
    switch (page.kind) {
        case 'settings':
            // One shared form follows the newest slot; a hidden web tab must not keep it.
            return active ? <WorkspaceSettingsSlot ownerKey={page.ownerKey} reloadNonce={reloadNonce} /> : null;
        case 'terminal':
            return <TerminalView workspaceId={page.ownerWorkspaceId} routingRef={page.ownerRoutingRef}
                openRequest={terminalOpenRequest} isActive={active} onSessionsChange={onTerminalSessionsChange} />;
        case 'automation':
            return <AutomationPage chatId={page.chatId} />;
        case 'notes':
            return <NotesView
                workspaceId={page.ownerWorkspaceId}
                sourceSelectionId={page.ownerRoutingRef ?? undefined}
                initialNotePath={notePath}
                navigation="local"
                layout="container"
                active={false}
                onSelectedNotePathChange={onNotesSelectionChange}
            />;
        case 'canvas':
            return <UnifiedCanvasTab
                routingRef={page.ownerRoutingRef}
                workspaceId={page.ownerWorkspaceId}
                scopeWorkspaceId={page.scopeWorkspaceId}
                canvasId={page.canvasId}
                chatId={page.chatId}
                {...(page.repoLabel ? { repoLabel: page.repoLabel } : {})}
                reloadNonce={reloadNonce}
                onClose={onClose ?? (() => {})}
                onDirtyChange={onDirtyChange}
                onRegisterSave={onRegisterSave}
                onTitleChange={onCanvasTitle}
            />;
        case 'ralph':
            return <RalphWorkflowPaneContainer
                key={page.sessionId}
                workspaceId={page.ownerWorkspaceId}
                sessionId={page.sessionId}
                selectedProcessId={selectedChatId}
                onClose={onClose}
                onSelectIteration={processId => dispatchRalphIterationSelect({
                    ownerWorkspaceId: page.ownerWorkspaceId, sessionId: page.sessionId, processId,
                })}
            />;
        case 'git':
            return <UnifiedGitTab
                scopeWorkspaceId={page.ownerWorkspaceId}
                onDirtyChange={onDirtyChange}
                onRegisterSave={onRegisterSave}
                reloadNonce={reloadNonce}
            />;
    }
}

/** The panel's automation for this page's chat; another chat's page shows nothing stale. */
function AutomationPage({ chatId }: { chatId: string }) {
    const view = useChatAutomationView();
    if (view === null || view.chatId !== chatId) return null;
    return <UnifiedAutomationTab automation={view.automation} />;
}
