import { useState, useEffect, useCallback } from 'react';
import { Dialog } from '../../ui/Dialog';
import { Button } from '../../ui';
import { ModalJobAiControls, type ResolvedModalJobAiSelection, useModalJobAiSelection } from '../../shared/ModalJobAiControls';
import { tr } from '../../../i18n';

export interface SkillContextDialogProps {
    open: boolean;
    workspaceId?: string;
    skillName: string;
    targetSummary: string;
    onClose: () => void;
    onConfirm: (userContext: string, aiSelection: ResolvedModalJobAiSelection) => Promise<void>;
}

export function SkillContextDialog({ open, workspaceId, skillName, targetSummary, onClose, onConfirm }: SkillContextDialogProps) {
    const [userContext, setUserContext] = useState('');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const aiSelection = useModalJobAiSelection({ workspaceId, mode: 'autopilot' });

    useEffect(() => {
        if (open) {
            setUserContext('');
            setLoading(false);
            setError(null);
        }
    }, [open]);

    const handleConfirm = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            await onConfirm(userContext.trim(), aiSelection.resolved);
        } catch (err) {
            setError(err instanceof Error ? err.message : tr('chat.failedToEnqueueSkill'));
        } finally {
            setLoading(false);
        }
    }, [aiSelection.resolved, onConfirm, userContext]);

    return (
        <Dialog
            open={open}
            onClose={onClose}
            title={tr('chat.runSkillSkillName', { skillName })}
            footer={
                <>
                    <Button variant="secondary" onClick={onClose} disabled={loading}>
                        {tr('common.cancel')}
                    </Button>
                    <Button variant="primary" onClick={handleConfirm} disabled={loading}>
                        {loading ? tr('chat.running3') : tr('chat.run')}
                    </Button>
                </>
            }
        >
            <p className="text-xs text-ink-faint dark:text-ink-dark-faint mb-2">{targetSummary}</p>
            <textarea
                className="w-full rounded border border-[#c8c8c8] dark:border-line-dark-strong bg-white dark:bg-page-dark text-sm text-ink dark:text-ink-dark p-2 resize-none focus:outline-none focus:ring-1 focus:ring-accent"
                rows={4}
                placeholder={tr('chat.addInstructionsOrContextForThe')}
                value={userContext}
                onChange={e => setUserContext(e.target.value)}
                disabled={loading}
                onKeyDown={e => {
                    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                        e.preventDefault();
                        handleConfirm();
                    }
                }}
            />
            <div className="mt-2">
                <ModalJobAiControls
                    selection={aiSelection}
                    disabled={loading}
                    testIdPrefix="skill-context"
                />
            </div>
            {error && (
                <p className="text-xs text-red-600 dark:text-red-400 mt-1">{error}</p>
            )}
        </Dialog>
    );
}
