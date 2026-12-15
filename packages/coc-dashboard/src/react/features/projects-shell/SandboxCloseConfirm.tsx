/**
 * "Resolve and close sandbox" asks first when the sandbox still has work in
 * flight: chats running or queued (closing stops them), chats waiting on an
 * answer (their questions are dropped), and repo work no pull request carries
 * (kept only on the sandbox's branch on its server).
 */
import type { RemoteProjectChat, SandboxCloseCheck } from '@plusplusoneplusplus/coc-shared/coc';
import { Dialog } from '../../ui/Dialog';
import { Button } from '../../ui/Button';

const RUNNING = new Set(['queued', 'running', 'cancelling']);

/** The host's answer when it has the shape of a close check, else null (older host). */
export function asCloseCheck(value: unknown): SandboxCloseCheck | null {
    const v = value as Partial<SandboxCloseCheck> | null | undefined;
    return v && Array.isArray(v.running) && Array.isArray(v.waiting) && Array.isArray(v.repos) ? v as SandboxCloseCheck : null;
}

/** True when closing would cut something short, so the user should confirm. */
export function closeCheckNeedsConfirm(check: SandboxCloseCheck): boolean {
    return check.running.length > 0 || check.waiting.length > 0 || check.repos.length > 0;
}

/**
 * The same check from the chat listing alone, for hosts without
 * a close check (GetSandbox `close_check`): running and waiting chats only.
 */
export function closeCheckFromListing(chat: RemoteProjectChat): SandboxCloseCheck {
    const check: SandboxCloseCheck = { running: [], waiting: [], repos: [] };
    const seen = new Set<string>();
    const add = (processId: string | undefined, title: string | undefined, status: string | undefined, questions: number | undefined) => {
        if (!processId || seen.has(processId)) {return;}
        seen.add(processId);
        if (status && RUNNING.has(status)) {
            check.running.push({ processId, ...(title ? { title } : {}), status });
        } else if (questions && questions > 0) {
            check.waiting.push({ processId, ...(title ? { title } : {}), questions });
        }
    };
    add(chat.processId, chat.title, chat.chatStatus, chat.pendingAskUserCount);
    for (const other of chat.sandboxChats ?? []) {
        if (other.resolvedAt) {continue;}
        add(other.processId, other.title || other.promptPreview, other.status, other.pendingAskUserCount);
    }
    return check;
}

function plural(n: number, one: string, many = `${one}s`): string {
    return `${n} ${n === 1 ? one : many}`;
}

function chatName(title: string | undefined): string {
    return title?.trim() ? `"${title.trim()}"` : 'Untitled chat';
}

export function SandboxCloseConfirmDialog({ check, onConfirm, onCancel }: {
    check: SandboxCloseCheck | null;
    onConfirm: () => void;
    onCancel: () => void;
}) {
    const running = check?.running ?? [];
    const waiting = check?.waiting ?? [];
    const repos = check?.repos ?? [];
    const uncommitted = repos.filter(r => r.uncommitted);
    const unpushed = repos.filter(r => r.unpushedCommits > 0);
    return (
        <Dialog
            id="sandbox-close-confirm-dialog"
            open={check !== null}
            onClose={onCancel}
            title={running.length > 0 ? 'Stop the running work and close this sandbox?' : 'Close this sandbox?'}
            footer={
                <>
                    <Button variant="secondary" data-testid="sandbox-close-cancel" onClick={onCancel}>Cancel</Button>
                    <Button variant="danger" data-testid="sandbox-close-confirm" onClick={onConfirm}>
                        {running.length > 0 ? 'Stop and close' : 'Close sandbox'}
                    </Button>
                </>
            }
        >
            <div className="space-y-3 text-[13px]" role="alertdialog" aria-label="This sandbox still has work in progress" data-testid="sandbox-close-details">
                {running.length > 0 && (
                    <div data-testid="sandbox-close-running">
                        <p className="font-semibold">Still running: {plural(running.length, 'chat')}. Closing stops {running.length === 1 ? 'it' : 'them'} mid-turn.</p>
                        <ul className="ml-4 list-disc">
                            {running.map(r => <li key={r.processId}>{chatName(r.title)} ({r.status === 'queued' ? 'queued' : 'running'})</li>)}
                        </ul>
                    </div>
                )}
                {waiting.length > 0 && (
                    <div data-testid="sandbox-close-waiting">
                        <p className="font-semibold">Waiting on your answer: {plural(waiting.length, 'chat')}. {waiting.length === 1 ? 'Its questions are' : 'Their questions are'} dropped.</p>
                        <ul className="ml-4 list-disc">
                            {waiting.map(w => <li key={w.processId}>{chatName(w.title)} ({plural(w.questions, 'question')})</li>)}
                        </ul>
                    </div>
                )}
                {(uncommitted.length > 0 || unpushed.length > 0) && (
                    <div data-testid="sandbox-close-unsaved">
                        <p className="font-semibold">Work not in a pull request:</p>
                        <ul className="ml-4 list-disc">
                            {uncommitted.map(r => <li key={`u-${r.name}`}>{r.name}: uncommitted changes (saved as a snapshot commit)</li>)}
                            {unpushed.map(r => <li key={`p-${r.name}`}>{r.name}: {plural(r.unpushedCommits, 'commit')} not pushed</li>)}
                        </ul>
                        <p>This stays only on the sandbox's branch on its server. Sending the chat a message brings the sandbox back.</p>
                    </div>
                )}
                <p className="text-[#616161] dark:text-[#a0a0a0]">The thread is resolved and the worktrees are removed; the branch is kept.</p>
            </div>
        </Dialog>
    );
}
