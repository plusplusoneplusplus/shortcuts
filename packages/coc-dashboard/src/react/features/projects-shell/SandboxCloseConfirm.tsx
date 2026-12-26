/**
 * "Resolve and close sandbox" asks first when the sandbox still has work in flight: chats running or queued (closing
 * stops them), chats waiting on an answer (their questions are dropped), and repo work no pull request carries (kept
 * only on the sandbox's branch on its server).
 */
import { create } from '@bufbuild/protobuf';
import { SandboxChatSchema, SandboxCloseCheckSchema, type SandboxCloseCheck, type SandboxThread } from '@plusplusoneplusplus/coc-api';
import { Dialog } from '../../ui/Dialog';
import { Button } from '../../ui/Button';
import { tr } from '../../../i18n';

const RUNNING = new Set(['queued', 'running', 'cancelling']);

/** True when closing would cut something short, so the user should confirm. */
export function closeCheckNeedsConfirm(check: SandboxCloseCheck): boolean {
    return check.running.length > 0 || check.waiting.length > 0 || check.repos.length > 0;
}

/**
 * The same check from the thread listing alone, for when the host does not
 * answer GetSandbox's `close_check`: running and waiting chats only.
 */
export function closeCheckFromListing(chat: SandboxThread): SandboxCloseCheck {
    const check = create(SandboxCloseCheckSchema);
    const seen = new Set<string>();
    const add = (chatId: string, title: string, status: string, questions: number) => {
        if (!chatId || seen.has(chatId)) {return;}
        seen.add(chatId);
        if (status && RUNNING.has(status)) {
            check.running.push(create(SandboxChatSchema, { chatId, title, status }));
        } else if (questions > 0) {
            check.waiting.push(create(SandboxChatSchema, { chatId, title, status: 'waiting', waitingOnYou: true, pendingQuestions: questions }));
        }
    };
    add(chat.chatId, chat.title, chat.chatStatus, chat.pendingQuestions);
    for (const other of chat.sandboxChats) {
        if (other.resolvedAt) {continue;}
        add(other.chatId, other.title || other.promptPreview, other.status, other.pendingQuestions);
    }
    return check;
}

function plural(n: number, one: string, many = `${one}s`): string {
    return `${n} ${n === 1 ? one : many}`;
}

function chatName(title: string | undefined): string {
    return title?.trim() ? `"${title.trim()}"` : tr('projects.untitledChat');
}

export function SandboxCloseConfirmDialog({ check, onConfirm, onCancel }: {
    check: SandboxCloseCheck | null;
    onConfirm: () => void;
    onCancel: () => void;
}) {
    const running = check?.running ?? [];
    const waiting = check?.waiting ?? [];
    const repos = check?.repos ?? [];
    const unreadable = repos.filter(r => r.unreadable);
    const uncommitted = repos.filter(r => r.uncommitted && !r.unreadable);
    const unpushed = repos.filter(r => r.unpushedCommits > 0);
    return (
        <Dialog
            id="sandbox-close-confirm-dialog"
            open={check !== null}
            onClose={onCancel}
            title={running.length > 0 ? tr('projects.stopTheRunningWorkAndClose') : tr('projects.closeThisSandbox')}
            footer={
                <>
                    <Button variant="secondary" data-testid="sandbox-close-cancel" onClick={onCancel}>{tr('common.cancel')}</Button>
                    <Button variant="danger" data-testid="sandbox-close-confirm" onClick={onConfirm}>
                        {running.length > 0 ? tr('projects.stopAndClose') : tr('projects.closeSandbox')}
                    </Button>
                </>
            }
        >
            <div className="space-y-3 text-[13px]" role="alertdialog" aria-label={tr('projects.thisSandboxStillHasWorkIn')} data-testid="sandbox-close-details">
                {running.length > 0 && (
                    <div data-testid="sandbox-close-running">
                        <p className="font-semibold">{tr('projects.stillRunningCountChatsClosingStops', { count: running.length })}</p>
                        <ul className="ml-4 list-disc">
                            {running.map(r => <li key={r.chatId}>{chatName(r.title)} ({r.status === 'queued' ? tr('projects.queued') : tr('projects.running2')})</li>)}
                        </ul>
                    </div>
                )}
                {waiting.length > 0 && (
                    <div data-testid="sandbox-close-waiting">
                        <p className="font-semibold">{tr('projects.waitingOnYourAnswerCountChats', { count: waiting.length })}</p>
                        <ul className="ml-4 list-disc">
                            {waiting.map(w => <li key={w.chatId}>{chatName(w.title)} ({plural(w.pendingQuestions, 'question')})</li>)}
                        </ul>
                    </div>
                )}
                {unreadable.length > 0 && (
                    <div data-testid="sandbox-close-unreadable">
                        <p className="font-semibold">{tr('projects.gitCantReadCheckout')}</p>
                        <ul className="ml-4 list-disc">
                            {unreadable.map(r => <li key={`r-${r.name}`}>{r.name}</li>)}
                        </ul>
                        <p>{tr('projects.unreadableWorkIsUnknown')}</p>
                    </div>
                )}
                {(uncommitted.length > 0 || unpushed.length > 0) && (
                    <div data-testid="sandbox-close-unsaved">
                        <p className="font-semibold">{tr('projects.workNotInAPullRequest')}</p>
                        <ul className="ml-4 list-disc">
                            {uncommitted.map(r => <li key={`u-${r.name}`}>{tr('projects.nameUncommittedChangesSavedAsA', { name: r.name })}</li>)}
                            {unpushed.map(r => <li key={`p-${r.name}`}>{tr('projects.nameCountCommitsNotPushed', { count: r.unpushedCommits, name: r.name })}</li>)}
                        </ul>
                        <p>{tr('projects.thisStaysOnlyOnTheSandboxs')}</p>
                    </div>
                )}
                <p className="text-ink-soft dark:text-ink-dark-soft">{tr('projects.theThreadIsResolvedAndThe')}</p>
            </div>
        </Dialog>
    );
}
