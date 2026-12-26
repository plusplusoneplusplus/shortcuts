import { useState, useEffect, useCallback } from 'react';
import { Dialog } from '../../ui/Dialog';
import { Button } from '../../ui';
import { tr } from '../../../i18n';

export interface SummarizeChatDialogProps {
    open: boolean;
    chatCount: number;
    onClose: () => void;
    onConfirm: (userPrompt: string) => Promise<void>;
}

export function SummarizeChatDialog({ open, chatCount, onClose, onConfirm }: SummarizeChatDialogProps) {
    const [userPrompt, setUserPrompt] = useState('');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        if (open) {
            setUserPrompt('');
            setLoading(false);
            setError(null);
        }
    }, [open]);

    const handleConfirm = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            await onConfirm(userPrompt.trim());
        } catch (err) {
            setError(err instanceof Error ? err.message : tr('chat.failedToSummarize'));
        } finally {
            setLoading(false);
        }
    }, [onConfirm, userPrompt]);

    const subtitle = chatCount === 1
        ? tr('chat.summarizing1Conversation')
        : tr('chat.summarizingChatCountConversations', { chatCount });

    return (
        <Dialog
            open={open}
            onClose={onClose}
            title={tr('chat.summarizeChats')}
            footer={
                <>
                    <Button variant="secondary" onClick={onClose} disabled={loading}>
                        {tr('common.cancel')}
                    </Button>
                    <Button variant="primary" onClick={handleConfirm} disabled={loading}>
                        {loading ? tr('chat.summarizing') : tr('chat.summarize')}
                    </Button>
                </>
            }
        >
            <p className="text-xs text-ink-faint dark:text-ink-dark-faint mb-2">{subtitle}</p>
            <textarea
                className="w-full rounded border border-[#c8c8c8] dark:border-line-dark-strong bg-white dark:bg-page-dark text-sm text-ink dark:text-ink-dark p-2 resize-none focus:outline-none focus:ring-1 focus:ring-accent"
                rows={4}
                placeholder={tr('chat.optionalAddAQuestionOrFocus')}
                value={userPrompt}
                onChange={e => setUserPrompt(e.target.value)}
                disabled={loading}
                onKeyDown={e => {
                    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                        e.preventDefault();
                        handleConfirm();
                    }
                }}
            />
            {error && (
                <p className="text-xs text-red-600 dark:text-red-400 mt-1">{error}</p>
            )}
        </Dialog>
    );
}
