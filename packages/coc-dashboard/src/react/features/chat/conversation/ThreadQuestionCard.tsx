/**
 * ThreadQuestionCard — a project thread's open ask_user questions, shown under its "Needs your answer" result in the
 * project chat, like the Claude app. The card reads the thread's questions from the server that runs it and answers
 * them there, so the thread's own card and this one answer the same question set: whichever is used first wins, and
 * the other closes. Once answered, the card keeps the questions and the chosen answers.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { chatReads } from '../../../api/chatReads';
import { useCocClient } from '../../../repos/cloneRouting';
import type { AnsweredQuestionRecord } from '../../../api/chatRecords';
import { AnsweredCard, AnsweredQuestion, type AnsweredPick } from '../AnsweredCard';
import { AskUserInline } from '../AskUserInline';
import { hydrateAskUserBatch } from '../hooks/hydrateAskUserBatch';
import type { AskUserBatch, AskUserQuestion } from '../hooks/useChatSSE';
import { useRelayThreadHost, type RelayThreadQuestions, type RelayThreadRef } from './relayThreadContext';
import { tr } from '../../../../i18n';

/** The card for one waiting thread; nothing outside a view that lists the thread. */
export function ThreadQuestionCard({ thread, batchId }: { thread: RelayThreadRef; batchId?: string }) {
    const source = useRelayThreadHost()?.questionsFor?.(thread);
    return source ? <ThreadQuestions source={source} batchId={batchId} /> : null;
}

/** The picked options, then what was typed; else what the answer says (skipped, stored). */
function picksOf(q: AnsweredQuestionRecord): AnsweredPick[] {
    const picks = [...q.chosen.map(at => q.options[at]), ...(q.typed ? [{ label: q.typed }] : [])];
    return picks.length > 0 ? picks : [{ label: q.answer }];
}

type CardState = { kind: 'loading' } | { kind: 'open'; batch: AskUserBatch } | { kind: 'answered'; questions: AnsweredQuestionRecord[] } | { kind: 'closed'; dismissed: boolean } | { kind: 'unreadable' };

function ThreadQuestions({ source, batchId }: { source: RelayThreadQuestions; batchId?: string }) {
    const client = useCocClient(source.route);
    const [state, setState] = useState<CardState>({ kind: 'loading' });
    const [reads, setReads] = useState(0);
    // Set with each re-read this card asks for: whether it followed a Dismiss here.
    const dismissed = useRef(false);
    const reread = useCallback((wasDismissed?: boolean) => {
        dismissed.current = wasDismissed === true;
        setReads(n => n + 1);
    }, []);
    const { chatId, workspaceId, open } = source;

    useEffect(() => {
        let cancelled = false;
        chatReads(client).get(chatId, { workspace: workspaceId, exclude: ['conversation'] })
            .then(data => {
                if (cancelled) return;
                const pending = (data?.process?.pendingAskUser ?? []) as AskUserQuestion[];
                const batch = hydrateAskUserBatch(batchId ? pending.filter(q => q.batchId === batchId) : pending, null);
                const answered = ((data?.process?.answeredQuestions ?? []) as AnsweredQuestionRecord[]).filter(q => batchId && q.batchId === batchId);
                setState(prev => batch
                    ? { kind: 'open', batch: prev.kind === 'open' && prev.batch.batchId === batch.batchId ? prev.batch : batch }
                    : answered.length > 0 ? { kind: 'answered', questions: answered }
                    : { kind: 'closed', dismissed: dismissed.current });
            })
            .catch(() => { if (!cancelled) setState(prev => prev.kind === 'loading' ? { kind: 'unreadable' } : prev); });
        return () => { cancelled = true; };
    }, [client, chatId, workspaceId, batchId, open, reads]);

    if (state.kind === 'open') {
        return (
            <div className="mt-1.5" data-testid="thread-question-card">
                <AskUserInline key={state.batch.batchId} batch={state.batch} processId={chatId} workspaceId={source.route} onAnswered={reread} />
            </div>
        );
    }
    if (state.kind === 'answered') {
        return (
            <AnsweredCard testId="thread-question-answered">
                {state.questions.map(q => (
                    <AnsweredQuestion key={q.id} question={q.question} muted={q.skipped}
                        picks={picksOf(q)} />
                ))}
            </AnsweredCard>
        );
    }
    if (state.kind === 'closed') {
        return <div className="mt-0.5 text-[12.5px] text-[#8a8a8a] dark:text-[#7d7d7d]" data-testid="thread-question-closed">{state.dismissed ? tr('chat.dismissed') : tr('chat.closed')}</div>;
    }
    return null;
}
