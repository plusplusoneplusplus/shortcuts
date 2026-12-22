import { useCallback, useEffect, useMemo, useState } from 'react';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import { AutomationRunStatus, AutomationService, type AutomationRun, type DreamCard as DreamCardMessage, type DreamCardSchema, type DreamSourceRange } from '@plusplusoneplusplus/coc-api';
import type { ConvertDreamCardRequest, DreamCardCategory, DreamCardStatus, DreamConversionArtifactType, PerRepoPreferences } from '@plusplusoneplusplus/coc-shared/coc';
import { DREAM_CONVERSION_ARTIFACT_TYPES } from '@plusplusoneplusplus/coc-shared/coc';
import { Button, Card, Spinner, cn } from '../../ui';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { getCocClientForWorkspace, selectionIdForWorkspace } from '../../repos/cloneRegistry';
import { createRpcClient, rpcTargetOf } from '../../api/rpc';
import { getRepoPreferences, patchRepoPreferences } from '../../api/repoPreferences';
import { isDreamsEnabled } from '../../utils/config';
import { toQueueProcessId } from '../../utils/queue-process-id';
import { usePanelWorkspaceResourceOpener } from '../repo-detail/unified-right-panel/unifiedPanelWorkspaceResources';
import { notesFiles } from '../notes/notesFiles';
import { enqueueTask } from '../../queue/queueRpc';
import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';

/** A dream card as AutomationService answers it; category and status are one of the known names. */
type DreamCard = DreamCardMessage & { category: DreamCardCategory; status: DreamCardStatus };

/** AutomationService on the server that owns the workspace (its clone, for a remote one). */
function dreamsRpc(workspaceId: string) {
    return createRpcClient(AutomationService, rpcTargetOf(getCocClientForWorkspace(workspaceId)));
}

/** Moves a card to a new review status (UpdateDreamCard, mask `status`). */
async function reviewCard(card: MessageInitShape<typeof DreamCardSchema>): Promise<void> {
    await dreamsRpc(card.repoId ?? '').updateDreamCard({ card, updateMask: { paths: ['status'] } });
}

const isoOf = (t: Timestamp | undefined) => (t ? timestampDate(t).toISOString() : undefined);

type DreamFilterId = 'visible' | 'approved' | 'dismissed' | 'converted' | 'superseded' | 'all';
type DreamNextActionKind = 'skill-hardening-task' | 'note';

interface DreamsPanelProps {
    workspaceId: string;
}

const FILTERS: Array<{ id: DreamFilterId; label: string; statuses?: DreamCardStatus[]; includeHidden?: boolean }> = [
    { id: 'visible', label: tr('dreams.visible'), statuses: ['visible'] },
    { id: 'approved', label: tr('dreams.approved'), statuses: ['approved'], includeHidden: true },
    { id: 'dismissed', label: tr('dreams.dismissed'), statuses: ['dismissed'], includeHidden: true },
    { id: 'converted', label: tr('dreams.converted'), statuses: ['converted'], includeHidden: true },
    { id: 'superseded', label: tr('dreams.superseded'), statuses: ['superseded'], includeHidden: true },
    { id: 'all', label: tr('dreams.history'), includeHidden: true },
];

const CATEGORY_LABELS: Record<DreamCardCategory, string> = {
    'skill-or-prompt-improvement': tr('dreams.skillPrompt'),
    'user-workflow-suggestion': tr('dreams.workflow'),
    'product-improvement': tr('dreams.product'),
};

const CATEGORY_STYLES: Record<DreamCardCategory, string> = {
    'skill-or-prompt-improvement': 'bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300',
    'user-workflow-suggestion': 'bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300',
    'product-improvement': 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300',
};

const STATUS_STYLES: Record<DreamCardStatus, string> = {
    candidate: 'bg-[#f0f0f0] text-[#616161] dark:bg-[#333] dark:text-[#cccccc]',
    visible: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
    approved: 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300',
    dismissed: 'bg-[#f0f0f0] text-[#616161] dark:bg-[#333] dark:text-[#cccccc]',
    converted: 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300',
    superseded: 'bg-zinc-100 text-zinc-700 dark:bg-zinc-900/40 dark:text-zinc-300',
};

const CONVERSION_LABELS: Record<DreamConversionArtifactType, string> = {
    'skill-hardening-task': tr('dreams.skillHardeningTask'),
    note: tr('dreams.note'),
    memory: tr('dreams.memory'),
    'work-item': tr('dreams.workItem'),
    other: tr('dreams.other'),
};

const CATEGORY_DESCRIPTIONS: Record<DreamCardCategory, string> = {
    'skill-or-prompt-improvement': tr('dreams.improvesAnAgentSkillPromptOr'),
    'user-workflow-suggestion': tr('dreams.capturesARepeatableWorkflowWorthSaving'),
    'product-improvement': tr('dreams.suggestsAProductOrBacklogChange'),
};

const STATUS_LABELS: Record<DreamCardStatus, string> = {
    candidate: tr('dreams.candidate'),
    visible: tr('dreams.needsReview'),
    approved: tr('dreams.approved'),
    dismissed: tr('dreams.dismissed'),
    converted: tr('dreams.converted'),
    superseded: tr('dreams.superseded'),
};


function formatConfidence(confidence: number): string {
    return `${Math.round(confidence * 100)}%`;
}

function formatDate(iso: string | undefined): string {
    if (!iso) return tr('dreams.unknownLower');
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    return date.toLocaleString();
}

function statusLabel(status: DreamCardStatus): string {
    return STATUS_LABELS[status];
}

function sourceHash(workspaceId: string, processId: string): string {
    return '#repos/' + encodeURIComponent(selectionIdForWorkspace(workspaceId)) + '/activity/' + encodeURIComponent(processId);
}

function nextActionCopy(category: DreamCardCategory): string {
    switch (category) {
        case 'skill-or-prompt-improvement':
            return tr('dreams.queueASkillHardeningTaskWhen');
        case 'user-workflow-suggestion':
            return tr('dreams.saveThisAsANoteWhen');
        case 'product-improvement':
            return tr('dreams.createOrUpdateAWorkItem');
    }
}

function reviewGuidanceCopy(card: DreamCard): string {
    switch (card.status) {
        case 'candidate':
            return tr('dreams.thisCandidateIsStillHiddenFrom');
        case 'visible':
            return tr('dreams.approveThisIdeaToUnlockNext');
        case 'approved':
            return nextActionCopy(card.category);
        case 'dismissed':
            return tr('dreams.thisCardWasDismissedAndRemains');
        case 'converted':
            return tr('dreams.thisCardHasBeenLinkedTo');
        case 'superseded':
            return tr('dreams.thisCardWasReplacedByA');
    }
}

function truncateText(text: string, maxLength: number): string {
    const normalized = text.trim().replace(/\s+/g, ' ');
    if (normalized.length <= maxLength) {
        return normalized;
    }
    return `${normalized.slice(0, maxLength - 3).trim()}...`;
}

function formatSourceRanges(card: DreamCard): string {
    return card.sourceRanges
        .map(range => `- ${range.chatId} turns ${range.startTurnIndex}-${range.endTurnIndex}`)
        .join('\n');
}

function queueTaskActivityHash(workspaceId: string, run: AutomationRun): string {
    return sourceHash(workspaceId, run.chatId || toQueueProcessId(run.taskId || run.id));
}

const RUN_STATUS_LABELS: Partial<Record<AutomationRunStatus, string>> = {
    [AutomationRunStatus.RUNNING]: 'running',
    [AutomationRunStatus.SUCCEEDED]: 'succeeded',
    [AutomationRunStatus.FAILED]: 'failed',
    [AutomationRunStatus.MISSED]: 'missed',
};

const ACTION_FAILED = {
    approve: tr('dreams.failedToApprove'),
    dismiss: tr('dreams.failedToDismiss'),
    supersede: tr('dreams.failedToSupersede'),
    convert: tr('dreams.failedToConvert'),
};

function formatTurnRange(startTurnIndex: number, endTurnIndex: number): string {
    return startTurnIndex === endTurnIndex
        ? tr('dreams.turnIndex', { index: startTurnIndex })
        : tr('dreams.turnsStartToEnd', { start: startTurnIndex, end: endTurnIndex });
}

function sourceRangeLabel(range: DreamSourceRange, index: number): string {
    return tr('dreams.openSourceIndexStartTurnIndex', { index: index + 1, startTurnIndex: formatTurnRange(range.startTurnIndex, range.endTurnIndex) });
}

function sourceSummary(card: DreamCard): string {
    if (card.sourceRanges.length === 0) {
        return tr('dreams.noSourceRangesAreAttachedTo');
    }
    const conversationCount = new Set(card.sourceRanges.map(range => range.chatId)).size;
    return tr('dreams.evidenceFromCountSourceRangesAcross', { count: card.sourceRanges.length, conversationCount: tr('dreams.countConversations', { count: conversationCount }) });
}

function renderDreamMarkdown(card: DreamCard): string {
    return [
        `# Dream card ${card.id}`,
        '',
        `Category: ${CATEGORY_LABELS[card.category]}`,
        `Confidence: ${formatConfidence(card.confidence)}`,
        `Fingerprint: ${card.dedupFingerprint}`,
        '',
        '## Observed pattern',
        card.observedPattern,
        '',
        '## Why it matters',
        card.whyItMatters,
        '',
        '## Recommendation',
        card.recommendation,
        '',
        '## Expected impact',
        card.expectedImpact,
        '',
        '## Not already covered',
        card.notAlreadyCoveredRationale,
        '',
        '## Sources',
        formatSourceRanges(card),
    ].join('\n');
}

function renderSkillHardeningPrompt(card: DreamCard): string {
    return [
        'Use the skill-hardening process to turn this approved dream into a concrete skill or prompt improvement proposal.',
        '',
        renderDreamMarkdown(card),
        '',
        'Do not edit skills or prompts without an explicit user confirmation in that task.',
    ].join('\n');
}

function defaultNextActionKind(card: DreamCard): DreamNextActionKind {
    switch (card.category) {
        case 'skill-or-prompt-improvement':
            return 'skill-hardening-task';
        case 'user-workflow-suggestion':
            return 'note';
        case 'product-improvement':
            return 'note';
    }
}

function availableNextActions(card: DreamCard): Array<{ kind: DreamNextActionKind; label: string }> {
    switch (card.category) {
        case 'skill-or-prompt-improvement':
            return [{ kind: 'skill-hardening-task', label: tr('dreams.queueSkillHardeningTask') }];
        case 'user-workflow-suggestion':
            return [{ kind: 'note', label: tr('dreams.saveToNotes') }];
        case 'product-improvement':
            return [{ kind: 'note', label: tr('dreams.saveToNotes') }];
    }
}

function filterOptions(filterId: DreamFilterId) {
    const filter = FILTERS.find(entry => entry.id === filterId) ?? FILTERS[0];
    return {
        ...(filter.includeHidden ? { includeHidden: true } : {}),
        ...(filter.statuses ? { statuses: filter.statuses } : {}),
    };
}

async function runDreamsRequest<T>(request: () => Promise<T>, fallback: string): Promise<T> {
    try {
        return await request();
    } catch (error) {
        throw new Error(getSpaCocClientErrorMessage(error, fallback));
    }
}

function SummaryMetric({ label, value }: { label: string; value: string | number }) {
    return (
        <div className="rounded-md border border-[#e0e0e0] bg-white px-3 py-2 text-sm dark:border-[#3c3c3c] dark:bg-[#252526]">
            <div className="text-[11px] uppercase tracking-wide text-[#848484]">{label}</div>
            <div className="font-semibold text-[#1e1e1e] dark:text-[#cccccc]">{value}</div>
        </div>
    );
}

function EmptyState({ ranWithoutCards }: { ranWithoutCards: boolean }) {
    return (
        <div
            className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-[#d0d7de] p-8 text-center dark:border-[#3c3c3c]"
            data-testid="dreams-empty-state"
        >
            <div className="max-w-md space-y-2">
                <div className="text-sm font-semibold text-[#1e1e1e] dark:text-[#cccccc]">
                    {ranWithoutCards ? tr('dreams.noNewDreamsFromTheLatest') : tr('dreams.noDreamsToReview')}
                </div>
                <p className="text-xs text-[#616161] dark:text-[#999]">
                    {tr('dreams.dreamingOnlyShowsHighConfidenceDeduplicated')}
                </p>
            </div>
        </div>
    );
}

interface ConvertDialogProps {
    card: DreamCard;
    onClose: () => void;
    onSubmit: (request: ConvertDreamCardRequest) => Promise<void>;
}

function ConvertDialog({ card, onClose, onSubmit }: ConvertDialogProps) {
    const [artifactType, setArtifactType] = useState<DreamConversionArtifactType>(
        card.category === 'skill-or-prompt-improvement' ? 'skill-hardening-task' : 'note',
    );
    const [artifactId, setArtifactId] = useState('');
    const [artifactUrl, setArtifactUrl] = useState('');
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);

    async function handleSubmit() {
        const trimmedId = artifactId.trim();
        if (!trimmedId) {
            setError(tr('dreams.artifactIdIsRequired'));
            return;
        }
        setSaving(true);
        setError(null);
        try {
            await onSubmit({
                artifactType,
                artifactId: trimmedId,
                ...(artifactUrl.trim() ? { artifactUrl: artifactUrl.trim() } : {}),
            });
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    }

    return (
        <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
            onClick={event => { if (event.target === event.currentTarget) onClose(); }}
            data-testid="dream-convert-dialog"
        >
            <div className="w-full max-w-lg rounded-lg border border-[#d0d7de] bg-white p-4 shadow-xl dark:border-[#3c3c3c] dark:bg-[#252526]">
                <div className="mb-3">
                    <h3 className="text-sm font-semibold text-[#1e1e1e] dark:text-[#cccccc]">{tr('dreams.recordConversion')}</h3>
                    <p className="mt-1 text-xs text-[#616161] dark:text-[#999]">
                        {tr('dreams.thisOnlyLinksTheDreamCard')}
                    </p>
                </div>
                <div className="space-y-3">
                    <label className="block text-xs font-medium text-[#616161] dark:text-[#999]">
                        {tr('dreams.artifactType')}
                        <select
                            className="mt-1 w-full rounded border border-[#d0d7de] bg-white px-2 py-1 text-sm text-[#1e1e1e] dark:border-[#3c3c3c] dark:bg-[#1e1e1e] dark:text-[#cccccc]"
                            value={artifactType}
                            onChange={event => setArtifactType(event.target.value as DreamConversionArtifactType)}
                            data-testid="dream-convert-artifact-type"
                        >
                            {DREAM_CONVERSION_ARTIFACT_TYPES.filter(type => type !== 'work-item').map(type => (
                                <option key={type} value={type}>{CONVERSION_LABELS[type]}</option>
                            ))}
                        </select>
                    </label>
                    <label className="block text-xs font-medium text-[#616161] dark:text-[#999]">
                        {tr('dreams.artifactId')}
                        <input
                            className="mt-1 w-full rounded border border-[#d0d7de] bg-white px-2 py-1 text-sm text-[#1e1e1e] dark:border-[#3c3c3c] dark:bg-[#1e1e1e] dark:text-[#cccccc]"
                            value={artifactId}
                            onChange={event => setArtifactId(event.target.value)}
                            placeholder={tr('dreams.wi123NotePathTaskId')}
                            data-testid="dream-convert-artifact-id"
                        />
                    </label>
                    <label className="block text-xs font-medium text-[#616161] dark:text-[#999]">
                        {tr('dreams.artifactUrlOptional')}
                        <input
                            className="mt-1 w-full rounded border border-[#d0d7de] bg-white px-2 py-1 text-sm text-[#1e1e1e] dark:border-[#3c3c3c] dark:bg-[#1e1e1e] dark:text-[#cccccc]"
                            value={artifactUrl}
                            onChange={event => setArtifactUrl(event.target.value)}
                            placeholder="https://..."
                            data-testid="dream-convert-artifact-url"
                        />
                    </label>
                    {error && <div className="text-xs text-red-600 dark:text-red-400" role="alert">{error}</div>}
                </div>
                <div className="mt-4 flex items-center justify-end gap-2">
                    <Button variant="ghost" size="sm" onClick={onClose} disabled={saving}>{tr('common.cancel')}</Button>
                    <Button size="sm" onClick={handleSubmit} loading={saving} data-testid="dream-convert-submit">
                        {tr('dreams.recordConversion')}
                    </Button>
                </div>
            </div>
        </div>
    );
}

interface NextActionDialogProps {
    card: DreamCard;
    workspaceId: string;
    onClose: () => void;
    onConverted: (request: ConvertDreamCardRequest) => Promise<void>;
}

function NextActionDialog({ card, workspaceId, onClose, onConverted }: NextActionDialogProps) {
    const [actionKind, setActionKind] = useState<DreamNextActionKind>(defaultNextActionKind(card));
    const [skillPrompt, setSkillPrompt] = useState(renderSkillHardeningPrompt(card));
    const [notePath, setNotePath] = useState(`Dreams/${card.id}.md`);
    const [noteContent, setNoteContent] = useState(renderDreamMarkdown(card));
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const actionOptions = availableNextActions(card);

    async function handleSubmit() {
        setSaving(true);
        setError(null);
        try {
            const client = getCocClientForWorkspace(workspaceId);
            if (actionKind === 'skill-hardening-task') {
                const prompt = skillPrompt.trim();
                if (!prompt) throw new Error(tr('dreams.skillHardeningPromptIsRequired'));
                const result = await enqueueTask(client, {
                    type: 'chat',
                    priority: 'normal',
                    repoId: workspaceId,
                    displayName: `Dream next action: ${truncateText(card.recommendation, 48)}`,
                    payload: {
                        kind: 'chat',
                        mode: 'ask',
                        prompt,
                        workspaceId,
                        context: {
                            skills: ['skill-hardening'],
                            dreamCardId: card.id,
                            sourceRanges: card.sourceRanges.map(range => ({ processId: range.chatId, startTurnIndex: range.startTurnIndex, endTurnIndex: range.endTurnIndex })),
                        },
                    },
                });
                await onConverted({
                    artifactType: 'skill-hardening-task',
                    artifactId: result.task.id,
                });
            } else {
                const path = notePath.trim();
                const content = noteContent.trim();
                if (!path) throw new Error(tr('dreams.notePathIsRequired'));
                if (!content) throw new Error(tr('dreams.noteContentIsRequired'));
                await notesFiles(client).saveContent(workspaceId, path, content);
                // A note opens in the workspace's Notes panel tab by its path.
                await onConverted({
                    artifactType: 'note',
                    artifactId: path,
                });
            }
            onClose();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    }

    return (
        <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
            onClick={event => { if (event.target === event.currentTarget) onClose(); }}
            data-testid="dream-next-action-dialog"
        >
            <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-lg border border-[#d0d7de] bg-white p-4 shadow-xl dark:border-[#3c3c3c] dark:bg-[#252526]">
                <div className="mb-3">
                    <h3 className="text-sm font-semibold text-[#1e1e1e] dark:text-[#cccccc]">{tr('dreams.takeApprovedNextAction')}</h3>
                    <p className="mt-1 text-xs text-[#616161] dark:text-[#999]">
                        {tr('dreams.thisPerformsTheSelectedActionOnly')}
                    </p>
                </div>
                <div className="space-y-3">
                    <label className="block text-xs font-medium text-[#616161] dark:text-[#999]">
                        {tr('dreams.action')}
                        <select
                            className="mt-1 w-full rounded border border-[#d0d7de] bg-white px-2 py-1 text-sm text-[#1e1e1e] dark:border-[#3c3c3c] dark:bg-[#1e1e1e] dark:text-[#cccccc]"
                            value={actionKind}
                            onChange={event => setActionKind(event.target.value as DreamNextActionKind)}
                            data-testid="dream-next-action-kind"
                        >
                            {actionOptions.map(option => (
                                <option key={option.kind} value={option.kind}>{option.label}</option>
                            ))}
                        </select>
                    </label>

                    {actionKind === 'skill-hardening-task' && (
                        <label className="block text-xs font-medium text-[#616161] dark:text-[#999]">
                            {tr('dreams.skillHardeningTaskPrompt')}
                            <textarea
                                className="mt-1 h-56 w-full rounded border border-[#d0d7de] bg-white px-2 py-1 font-mono text-xs text-[#1e1e1e] dark:border-[#3c3c3c] dark:bg-[#1e1e1e] dark:text-[#cccccc]"
                                value={skillPrompt}
                                onChange={event => setSkillPrompt(event.target.value)}
                                data-testid="dream-next-action-skill-prompt"
                            />
                        </label>
                    )}

                    {actionKind === 'note' && (
                        <>
                            <label className="block text-xs font-medium text-[#616161] dark:text-[#999]">
                                {tr('dreams.notePath')}
                                <input
                                    className="mt-1 w-full rounded border border-[#d0d7de] bg-white px-2 py-1 text-sm text-[#1e1e1e] dark:border-[#3c3c3c] dark:bg-[#1e1e1e] dark:text-[#cccccc]"
                                    value={notePath}
                                    onChange={event => setNotePath(event.target.value)}
                                    data-testid="dream-next-action-note-path"
                                />
                            </label>
                            <label className="block text-xs font-medium text-[#616161] dark:text-[#999]">
                                {tr('dreams.noteContent')}
                                <textarea
                                    className="mt-1 h-56 w-full rounded border border-[#d0d7de] bg-white px-2 py-1 font-mono text-xs text-[#1e1e1e] dark:border-[#3c3c3c] dark:bg-[#1e1e1e] dark:text-[#cccccc]"
                                    value={noteContent}
                                    onChange={event => setNoteContent(event.target.value)}
                                    data-testid="dream-next-action-note-content"
                                />
                            </label>
                        </>
                    )}

                    {error && <div className="text-xs text-red-600 dark:text-red-400" role="alert">{error}</div>}
                </div>
                <div className="mt-4 flex items-center justify-end gap-2">
                    <Button variant="ghost" size="sm" onClick={onClose} disabled={saving}>{tr('common.cancel')}</Button>
                    <Button size="sm" onClick={handleSubmit} loading={saving} data-testid="dream-next-action-submit">
                        {tr('dreams.confirmAndRecordConversion')}
                    </Button>
                </div>
            </div>
        </div>
    );
}

interface DreamCardViewProps {
    card: DreamCard;
    workspaceId: string;
    busyAction: string | null;
    onApprove: (card: DreamCard) => void;
    onDismiss: (card: DreamCard) => void;
    onConvert: (card: DreamCard) => void;
    onTakeNextAction: (card: DreamCard) => void;
    onSupersede: (card: DreamCard) => void;
}

function DreamCardView({
    card,
    workspaceId,
    busyAction,
    onApprove,
    onDismiss,
    onConvert,
    onTakeNextAction,
    onSupersede,
}: DreamCardViewProps) {
    const canApprove = card.status === 'visible';
    const canDismiss = card.status === 'visible';
    const canTakeNextAction = card.status === 'approved';
    const canConvert = card.status === 'visible' || card.status === 'approved';
    const canSupersede = card.status === 'visible' || card.status === 'candidate';
    const isBusy = busyAction?.startsWith(`${card.id}:`) ?? false;
    const updatedAt = formatDate(isoOf(card.updatedAt));
    const openPanelResource = usePanelWorkspaceResourceOpener(workspaceId);
    const noteArtifact = card.conversion?.artifactType === 'note' ? card.conversion.artifactId : null;

    return (
        <Card className="bg-white p-4 dark:bg-[#252526]" data-testid={`dream-card-${card.id}`} aria-label={tr('dreams.dreamCardIdStatus', { id: card.id, status: statusLabel(card.status) })}>
            <div className="flex flex-col gap-4">
                <div className="flex flex-col gap-2 md:flex-row md:items-start md:justify-between">
                    <div className="min-w-0 space-y-2">
                        <div className="flex flex-wrap items-center gap-2">
                            <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-semibold', CATEGORY_STYLES[card.category])}>
                                {CATEGORY_LABELS[card.category]}
                            </span>
                            <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-semibold', STATUS_STYLES[card.status])}>
                                {statusLabel(card.status)}
                            </span>
                            <span className="rounded-full bg-[#eeecfc] px-2 py-0.5 text-[11px] font-semibold text-[#5b4bdb] dark:bg-[#8577f5]/20 dark:text-[#79c0ff]">
                                {tr('dreams.confidenceConfidence', { confidence: formatConfidence(card.confidence) })}
                            </span>
                        </div>
                        <div>
                            <h3 className="text-sm font-semibold text-[#1e1e1e] dark:text-[#cccccc]">
                                {CATEGORY_DESCRIPTIONS[card.category]}
                            </h3>
                            <p className="mt-1 text-xs text-[#616161] dark:text-[#999]" data-testid={`dream-source-summary-${card.id}`}>
                                {sourceSummary(card)}
                            </p>
                        </div>
                    </div>
                    <div className="shrink-0 text-[11px] text-[#848484]">{tr('dreams.updatedUpdatedAt', { updatedAt })}</div>
                </div>

                <section
                    className="rounded-lg border border-[#bfdbfe] bg-[#f2f1fd] p-3 dark:border-[#1d4ed8]/60 dark:bg-[#1e3a8a]/20"
                    data-testid={`dream-recommendation-${card.id}`}
                >
                    <h4 className="text-xs font-semibold uppercase tracking-wide text-[#5b4bdb] dark:text-[#79c0ff]">{tr('dreams.recommendedNextStep')}</h4>
                    <p className="mt-1 text-sm font-medium text-[#1e1e1e] dark:text-[#cccccc]">{card.recommendation}</p>
                </section>

                <section>
                    <h4 className="text-xs font-semibold uppercase tracking-wide text-[#848484]">{tr('dreams.whatCoCNoticed')}</h4>
                    <p className="mt-1 text-sm text-[#1e1e1e] dark:text-[#cccccc]">{card.observedPattern}</p>
                </section>

                <div className="grid gap-3 md:grid-cols-2">
                    <section>
                        <h4 className="text-xs font-semibold uppercase tracking-wide text-[#848484]">{tr('dreams.whyItMatters')}</h4>
                        <p className="mt-1 text-sm text-[#1e1e1e] dark:text-[#cccccc]">{card.whyItMatters}</p>
                    </section>
                    <section>
                        <h4 className="text-xs font-semibold uppercase tracking-wide text-[#848484]">{tr('dreams.expectedImpact')}</h4>
                        <p className="mt-1 text-sm text-[#1e1e1e] dark:text-[#cccccc]">{card.expectedImpact}</p>
                    </section>
                    <section>
                        <h4 className="text-xs font-semibold uppercase tracking-wide text-[#848484]">{tr('dreams.coverageCheck')}</h4>
                        <p className="mt-1 text-sm text-[#1e1e1e] dark:text-[#cccccc]">{card.notAlreadyCoveredRationale}</p>
                    </section>
                </div>

                <div
                    className="rounded-md border border-[#e0e0e0] bg-[#f6f8fa] p-3 text-xs text-[#616161] dark:border-[#3c3c3c] dark:bg-[#1e1e1e] dark:text-[#999]"
                    data-testid={`dream-review-guidance-${card.id}`}
                >
                    <div className="font-semibold uppercase tracking-wide text-[#848484]">{tr('dreams.reviewGuidance')}</div>
                    <p className="mt-1">{reviewGuidanceCopy(card)}</p>
                </div>

                {(card.criticRationale || card.dedupRationale || card.conversion) && (
                    <div className="space-y-1 rounded-md bg-[#f6f8fa] p-3 text-xs text-[#616161] dark:bg-[#1e1e1e] dark:text-[#999]">
                        <div className="font-semibold uppercase tracking-wide text-[#848484]">{tr('dreams.reviewNotes')}</div>
                        {card.criticRationale && <p><strong>{tr('dreams.criticRationale')}</strong> {card.criticRationale}</p>}
                        {card.dedupRationale && <p><strong>{tr('dreams.dedupRationale')}</strong> {card.dedupRationale}</p>}
                        {card.conversion && (
                            <p>
                                <strong>{tr('dreams.conversionRecorded')}</strong> {CONVERSION_LABELS[card.conversion.artifactType as DreamConversionArtifactType]} {card.conversion.artifactId}
                                {noteArtifact ? openPanelResource && (
                                    <>
                                        {' '}
                                        <button type="button" className="text-[#5b4bdb] hover:underline" data-testid={`dream-open-note-${card.id}`}
                                            onClick={() => openPanelResource('notes', { notePath: noteArtifact })}>{tr('dreams.openNote')}</button>
                                    </>
                                ) : card.conversion.artifactUrl && (
                                    <>
                                        {' '}
                                        <a className="text-[#5b4bdb] hover:underline" href={card.conversion.artifactUrl} target="_blank" rel="noreferrer">{tr('dreams.openArtifact')}</a>
                                    </>
                                )}
                            </p>
                        )}
                    </div>
                )}

                <div>
                    <h4 className="text-xs font-semibold uppercase tracking-wide text-[#848484]">{tr('dreams.sourceEvidence')}</h4>
                    <div className="mt-1 flex flex-wrap gap-2">
                        {card.sourceRanges.length === 0 ? (
                            <p className="text-xs text-[#616161] dark:text-[#999]" data-testid={`dream-no-source-evidence-${card.id}`}>
                                {tr('dreams.noSourceEvidenceAttached')}
                            </p>
                        ) : (
                            card.sourceRanges.map((range, index) => (
                                <a
                                    key={`${range.chatId}:${range.startTurnIndex}:${range.endTurnIndex}`}
                                    className="rounded border border-[#d0d7de] px-2 py-1 text-xs text-[#5b4bdb] hover:bg-[#eeecfc] dark:border-[#3c3c3c] dark:text-[#79c0ff] dark:hover:bg-[#8577f5]/20"
                                    href={sourceHash(workspaceId, range.chatId)}
                                    title={`${range.chatId} ${formatTurnRange(range.startTurnIndex, range.endTurnIndex)}`}
                                    data-testid="dream-source-link"
                                >
                                    {sourceRangeLabel(range, index)}
                                </a>
                            ))
                        )}
                    </div>
                </div>

                <div className="flex flex-col gap-2 border-t border-[#e0e0e0] pt-3 dark:border-[#3c3c3c] md:flex-row md:items-center md:justify-between">
                    <div className="min-w-0 text-[11px] text-[#848484]">
                        <div className="truncate font-mono" title={card.dedupFingerprint}>{tr('dreams.fingerprintDedupFingerprint', { dedupFingerprint: card.dedupFingerprint })}</div>
                        {card.status === 'approved' && <div className="mt-1">{nextActionCopy(card.category)}</div>}
                    </div>
                    <div className="flex flex-wrap gap-2">
                        {canApprove && (
                            <Button size="sm" onClick={() => onApprove(card)} loading={busyAction === `${card.id}:approve`} disabled={isBusy}>
                                {tr('dreams.approve')}
                            </Button>
                        )}
                        {canDismiss && (
                            <Button size="sm" variant="ghost" onClick={() => onDismiss(card)} loading={busyAction === `${card.id}:dismiss`} disabled={isBusy}>
                                {tr('common.dismiss')}
                            </Button>
                        )}
                        {canTakeNextAction && (
                            <Button size="sm" onClick={() => onTakeNextAction(card)} disabled={isBusy} data-testid={`dream-next-action-${card.id}`}>
                                {tr('dreams.takeNextAction')}
                            </Button>
                        )}
                        {canConvert && (
                            <Button size="sm" variant="secondary" onClick={() => onConvert(card)} disabled={isBusy} data-testid={`dream-convert-${card.id}`}>
                                {tr('dreams.recordConversion')}
                            </Button>
                        )}
                        {canSupersede && (
                            <Button size="sm" variant="ghost" onClick={() => onSupersede(card)} loading={busyAction === `${card.id}:supersede`} disabled={isBusy}>
                                {tr('dreams.supersede')}
                            </Button>
                        )}
                    </div>
                </div>
            </div>
        </Card>
    );
}

export function DreamsPanel({ workspaceId }: DreamsPanelProps) {
    const globalEnabled = isDreamsEnabled();
    const [preferencesLoading, setPreferencesLoading] = useState(globalEnabled);
    const [preferencesError, setPreferencesError] = useState<string | null>(null);
    const [workspaceEnabled, setWorkspaceEnabled] = useState(false);
    const [enablingWorkspace, setEnablingWorkspace] = useState(false);
    const [activeFilter, setActiveFilter] = useState<DreamFilterId>('visible');
    const [cards, setCards] = useState<DreamCard[]>([]);
    const [cardsLoading, setCardsLoading] = useState(false);
    const [cardsError, setCardsError] = useState<string | null>(null);
    const [runningNow, setRunningNow] = useState(false);
    const [lastRun, setLastRun] = useState<AutomationRun | null>(null);
    const [busyAction, setBusyAction] = useState<string | null>(null);
    const [convertCard, setConvertCard] = useState<DreamCard | null>(null);
    const [nextActionCard, setNextActionCard] = useState<DreamCard | null>(null);

    const selectedFilter = useMemo(
        () => FILTERS.find(filter => filter.id === activeFilter) ?? FILTERS[0],
        [activeFilter],
    );

    useEffect(() => {
        if (!globalEnabled) {
            setPreferencesLoading(false);
            setWorkspaceEnabled(false);
            return;
        }

        let cancelled = false;
        setPreferencesLoading(true);
        setPreferencesError(null);
        runDreamsRequest<PerRepoPreferences>(
            () => getRepoPreferences(getCocClientForWorkspace(workspaceId), workspaceId),
            tr('dreams.failedToLoadDreamPreferences'),
        )
            .then(preferences => {
                if (!cancelled) {
                    setWorkspaceEnabled(preferences.dreams?.enabled === true);
                }
            })
            .catch(error => {
                if (!cancelled) {
                    setPreferencesError(error instanceof Error ? error.message : String(error));
                    setWorkspaceEnabled(false);
                }
            })
            .finally(() => {
                if (!cancelled) setPreferencesLoading(false);
            });
        return () => { cancelled = true; };
    }, [globalEnabled, workspaceId]);

    const loadCards = useCallback(async () => {
        if (!globalEnabled || !workspaceEnabled) return;
        setCardsLoading(true);
        setCardsError(null);
        try {
            const nextCards = await runDreamsRequest(
                async () => {
                    const options = filterOptions(activeFilter);
                    const res = await dreamsRpc(workspaceId).listDreamCards({ repoId: workspaceId, includeHidden: options.includeHidden === true, statuses: options.statuses ?? [] });
                    return res.cards as DreamCard[];
                },
                tr('dreams.failedToLoadDreamCards'),
            );
            setCards(nextCards);
        } catch (error) {
            setCardsError(error instanceof Error ? error.message : String(error));
            setCards([]);
        } finally {
            setCardsLoading(false);
        }
    }, [activeFilter, globalEnabled, workspaceEnabled, workspaceId]);

    useEffect(() => {
        void loadCards();
    }, [loadCards]);

    async function enableWorkspaceDreams() {
        setEnablingWorkspace(true);
        setPreferencesError(null);
        try {
            await runDreamsRequest(
                () => patchRepoPreferences(getCocClientForWorkspace(workspaceId), workspaceId, { dreams: { enabled: true } }),
                tr('dreams.failedToEnableWorkspaceDreams'),
            );
            setWorkspaceEnabled(true);
        } catch (error) {
            setPreferencesError(error instanceof Error ? error.message : String(error));
        } finally {
            setEnablingWorkspace(false);
        }
    }

    async function runNow() {
        setRunningNow(true);
        setCardsError(null);
        try {
            const result = await runDreamsRequest(
                async () => {
                    // The repo's dreams automation; running it queues a dream task.
                    const rpc = dreamsRpc(workspaceId);
                    const { automationId } = await rpc.listDreamCards({ repoId: workspaceId, statuses: ['visible'] });
                    const { run } = await rpc.runAutomation({ id: automationId });
                    if (!run) {throw new Error(tr('dreams.theServerDidNotStartA'));}
                    return run;
                },
                tr('dreams.failedToRunDreams'),
            );
            setLastRun(result);
        } catch (error) {
            setCardsError(error instanceof Error ? error.message : String(error));
        } finally {
            setRunningNow(false);
        }
    }

    async function performCardAction(
        card: DreamCard,
        action: 'approve' | 'dismiss' | 'supersede' | 'convert',
        request: () => Promise<void>,
    ) {
        setBusyAction(`${card.id}:${action}`);
        setCardsError(null);
        try {
            await runDreamsRequest(request, ACTION_FAILED[action]);
            await loadCards();
        } catch (error) {
            setCardsError(error instanceof Error ? error.message : String(error));
            throw error;
        } finally {
            setBusyAction(null);
        }
    }

    function supersedeCard(card: DreamCard) {
        const rationale = window.prompt(tr('dreams.whyShouldThisDreamBeSuperseded'));
        if (!rationale?.trim()) return;
        void performCardAction(card, 'supersede', () =>
            reviewCard({ id: card.id, repoId: workspaceId, status: 'superseded', dedupRationale: rationale.trim() }),
        ).catch(() => undefined);
    }

    const ranWithoutCards = false;

    if (!globalEnabled) {
        return (
            <div className="flex h-full items-center justify-center p-6" data-testid="dreams-disabled-by-flag">
                <div className="max-w-md rounded-lg border border-[#d0d7de] bg-white p-5 text-center dark:border-[#3c3c3c] dark:bg-[#252526]">
                    <h2 className="text-base font-semibold text-[#1e1e1e] dark:text-[#cccccc]">{tr('dreams.dreamingIsDisabled')}</h2>
                    <p className="mt-2 text-sm text-[#616161] dark:text-[#999]"><Tr k="dreams.enableTheGlobalDreamsEnabledFeature" tags={{ code: <code /> }} /></p>
                </div>
            </div>
        );
    }

    if (preferencesLoading) {
        return (
            <div className="flex h-full items-center justify-center" data-testid="dreams-loading">
                <Spinner />
            </div>
        );
    }

    if (preferencesError && !workspaceEnabled) {
        return (
            <div className="flex h-full items-center justify-center p-6" data-testid="dreams-error-state">
                <div className="max-w-md rounded-lg border border-red-200 bg-red-50 p-5 text-center text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300">
                    <h2 className="text-sm font-semibold">{tr('dreams.dreamsUnavailable')}</h2>
                    <p className="mt-2 text-xs">{preferencesError}</p>
                </div>
            </div>
        );
    }

    if (!workspaceEnabled) {
        return (
            <div className="flex h-full items-center justify-center p-6" data-testid="dreams-workspace-disabled">
                <div className="max-w-lg rounded-lg border border-[#d0d7de] bg-white p-5 text-center dark:border-[#3c3c3c] dark:bg-[#252526]">
                    <h2 className="text-base font-semibold text-[#1e1e1e] dark:text-[#cccccc]">{tr('dreams.workspaceDreamingIsOff')}</h2>
                    <p className="mt-2 text-sm text-[#616161] dark:text-[#999]">
                        {tr('dreams.dreamCardsAreOptInPer')}
                    </p>
                    {preferencesError && <p className="mt-2 text-xs text-red-600 dark:text-red-400">{preferencesError}</p>}
                    <div className="mt-4">
                        <Button onClick={enableWorkspaceDreams} loading={enablingWorkspace} data-testid="dreams-enable-workspace">
                            {tr('dreams.enableDreamsForThisWorkspace')}
                        </Button>
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div className="flex h-full min-h-0 flex-col bg-[#f6f8fa] dark:bg-[#1e1e1e]" data-testid="dreams-panel">
            <div className="flex flex-col gap-3 border-b border-[#d0d7de] bg-white px-4 py-3 dark:border-[#3c3c3c] dark:bg-[#252526] md:flex-row md:items-center md:justify-between">
                <div>
                    <h2 className="text-base font-semibold text-[#1e1e1e] dark:text-[#cccccc]">{'Dreams'}</h2>
                    <p className="text-xs text-[#616161] dark:text-[#999]">
                        {tr('dreams.reviewHighConfidenceOpportunitiesFoundDuring')}
                    </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <Button variant="secondary" size="sm" onClick={loadCards} loading={cardsLoading && cards.length > 0}>
                        {tr('common.refresh')}
                    </Button>
                    <Button size="sm" onClick={runNow} loading={runningNow} data-testid="dreams-run-now">
                        {tr('dreams.runDreamNow')}
                    </Button>
                </div>
            </div>

            {lastRun && (
                <div className="border-b border-[#d0d7de] bg-[#fff8e1] px-4 py-3 dark:border-[#3c3c3c] dark:bg-amber-950/20" data-testid="dreams-run-summary">
                    <div className="grid gap-2 md:grid-cols-4">
                        <SummaryMetric label={tr('dreams.task')} value={lastRun.taskId || lastRun.id} />
                        <SummaryMetric label={tr('dreams.status')} value={RUN_STATUS_LABELS[lastRun.status] ?? 'queued'} />
                        <SummaryMetric label={tr('dreams.trigger')} value={lastRun.trigger || 'manual'} />
                        <div className="rounded-md border border-[#e0e0e0] bg-white px-3 py-2 text-sm dark:border-[#3c3c3c] dark:bg-[#252526]">
                            <div className="text-[11px] uppercase tracking-wide text-[#848484]">{tr('dreams.activity')}</div>
                            <a
                                className="font-semibold text-[#5b4bdb] hover:underline dark:text-[#8577f5]"
                                href={queueTaskActivityHash(workspaceId, lastRun)}
                            >
                                {tr('dreams.openTask')}
                            </a>
                        </div>
                    </div>
                </div>
            )}

            <div className="flex flex-wrap items-center gap-2 border-b border-[#d0d7de] bg-white px-4 py-2 dark:border-[#3c3c3c] dark:bg-[#252526]">
                {FILTERS.map(filter => {
                    const active = filter.id === activeFilter;
                    return (
                        <button
                            key={filter.id}
                            className={cn(
                                'rounded-full px-3 py-1 text-xs font-semibold transition-colors',
                                active
                                    ? 'bg-[#5b4bdb] text-white dark:bg-[#8577f5] dark:text-[#1e1e1e]'
                                    : 'bg-[#f6f8fa] text-[#616161] hover:bg-[#eaeef2] dark:bg-[#1e1e1e] dark:text-[#999] dark:hover:bg-[#2a2a2a]',
                            )}
                            onClick={() => setActiveFilter(filter.id)}
                            data-testid={`dream-filter-${filter.id}`}
                        >
                            {filter.label}
                        </button>
                    );
                })}
            </div>

            {cardsError && (
                <div className="border-b border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300" role="alert">
                    {cardsError}
                </div>
            )}

            <div className="min-h-0 flex-1 overflow-y-auto p-4">
                {cardsLoading && cards.length === 0 ? (
                    <div className="flex h-full items-center justify-center" data-testid="dreams-cards-loading">
                        <Spinner />
                    </div>
                ) : cards.length === 0 ? (
                    <EmptyState ranWithoutCards={ranWithoutCards && selectedFilter.id === 'visible'} />
                ) : (
                    <div className="mx-auto flex max-w-5xl flex-col gap-3">
                        {cards.map(card => (
                            <DreamCardView
                                key={card.id}
                                card={card}
                                workspaceId={workspaceId}
                                busyAction={busyAction}
                                onApprove={approvedCard => void performCardAction(
                                    approvedCard,
                                    'approve',
                                    () => reviewCard({ id: approvedCard.id, repoId: workspaceId, status: 'approved' }),
                                ).catch(() => undefined)}
                                 onDismiss={dismissedCard => void performCardAction(
                                     dismissedCard,
                                     'dismiss',
                                     () => reviewCard({ id: dismissedCard.id, repoId: workspaceId, status: 'dismissed', dedupRationale: 'Dismissed from Dreams review.' }),
                                 ).catch(() => undefined)}
                                 onConvert={setConvertCard}
                                 onTakeNextAction={setNextActionCard}
                                 onSupersede={supersedeCard}
                             />
                         ))}
                    </div>
                )}
            </div>

            {convertCard && (
                <ConvertDialog
                    card={convertCard}
                    onClose={() => setConvertCard(null)}
                    onSubmit={async request => {
                        await performCardAction(
                            convertCard,
                            'convert',
                            () => reviewCard({ id: convertCard.id, repoId: workspaceId, status: 'converted', conversion: { artifactType: request.artifactType, artifactId: request.artifactId, artifactUrl: request.artifactUrl ?? '' } }),
                        );
                        setConvertCard(null);
                    }}
                />
            )}

            {nextActionCard && (
                <NextActionDialog
                    card={nextActionCard}
                    workspaceId={workspaceId}
                    onClose={() => setNextActionCard(null)}
                    onConverted={async request => {
                        await performCardAction(
                            nextActionCard,
                            'convert',
                            () => reviewCard({ id: nextActionCard.id, repoId: workspaceId, status: 'converted', conversion: { artifactType: request.artifactType, artifactId: request.artifactId, artifactUrl: request.artifactUrl ?? '' } }),
                        );
                    }}
                />
            )}
        </div>
    );
}
