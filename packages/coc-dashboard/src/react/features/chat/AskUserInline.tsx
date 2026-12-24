/** AskUserInline — renders one batched interactive ask_user form from the AI. */

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Code, ConnectError } from '@connectrpc/connect';
import type { MessageInitShape } from '@bufbuild/protobuf';
import type { AnswerSchema } from '@plusplusoneplusplus/coc-api';
import { useCocClient } from '../../repos/cloneRouting';
import { chatRpc } from '../../api/chatRpc';
import type { AskUserBatch, AskUserQuestion } from './hooks/useChatSSE';
import { textareaAnswerError, isDraftEdited } from '@plusplusoneplusplus/coc-shared/coc';
import { AskUserMarkdown } from './AskUserMarkdown';
import { DangerousCommandApprovalCard } from './DangerousCommandApprovalCard';
import { LlmToolApprovalCard } from './LlmToolApprovalCard';
import { ProjectAccessCard } from './ProjectAccessCard';
import { canRunSensitiveInputSink, runSensitiveInputSink } from './sensitiveInputSink';
import {
    clearAskUserDraft,
    clearOtherAskUserDraftsForProcess,
    getAskUserDraft,
    pruneExpiredAskUserDrafts,
    setAskUserDraft,
    type AskUserQuestionDisposition,
    type AskUserDraftValue,
} from './hooks/useAskUserDraftStore';
import { serverText, tr } from '../../../i18n';

export interface AskUserInlineProps {
    batch: AskUserBatch;
    processId: string;
    /** `dismissed`: closed with Dismiss rather than answered. */
    onAnswered: (dismissed?: boolean) => void;
    /** Owning workspace, so the ask_user reply routes to the chat's clone. */
    workspaceId?: string;
}

type AnswerValue = AskUserDraftValue;

interface QuestionState {
    value: AnswerValue;
    customText: string;
    disposition: AskUserQuestionDisposition;
    note: string;
}

const CUSTOM_OPTION_VALUE = '__ask_user_custom__';

/**
 * Compact option rows: the label and its description flow as inline text in one shrinkable column next to the
 * radio/checkbox.
 */
const OPTION_ROW_CLASS = 'flex w-full min-w-0 items-start gap-2 cursor-pointer group rounded px-1.5 py-[3px] hover:bg-black/[0.03] dark:hover:bg-white/5';
const OPTION_ROW_SELECTED_CLASS = 'bg-[#5b4bdb]/10';
const OPTION_INPUT_CLASS = 'h-3 w-3 shrink-0 mt-1 accent-[#5b4bdb]';
const OPTION_TEXT_CLASS = 'min-w-0 flex-1 [overflow-wrap:anywhere]';
const OPTION_LABEL_CLASS = 'min-w-0 text-[13px] leading-5 text-[#1e1e1e] dark:text-[#cccccc] group-hover:text-[#5b4bdb]';
const OPTION_DESCRIPTION_CLASS = 'min-w-0 ml-2 text-[11px] leading-5 text-[#848484] ask-user-markdown ask-user-markdown--description';

function RecommendedBadge() {
    return (
        <span
            className="ml-2 rounded bg-[#5b4bdb]/10 px-1.5 py-px text-[10px] font-medium text-[#5b4bdb] dark:text-[#a99cff]"
            data-testid="ask-user-option-recommended"
        >
            {tr('chat.recommended')}
        </span>
    );
}

function optionRowClass(selected: boolean): string {
    return selected ? `${OPTION_ROW_CLASS} ${OPTION_ROW_SELECTED_CLASS}` : OPTION_ROW_CLASS;
}
function initialValue(question: AskUserQuestion): AnswerValue {
    if (question.type === 'yes-no' || question.type === 'confirm') return null;
    if (question.type === 'multi-select') return (question.defaultValue as string[] | undefined) ?? [];
    if (question.type === 'text' || question.type === 'textarea') return (question.defaultValue as string | undefined) ?? '';
    return (question.defaultValue as string | undefined) ?? null;
}

function defaultQuestionState(question: AskUserQuestion): QuestionState {
    return {
        value: initialValue(question),
        customText: '',
        disposition: 'answer',
        note: '',
    };
}

function normalizeDraftValue(question: AskUserQuestion, value: AnswerValue, fallback: AnswerValue): AnswerValue {
    if (question.type === 'multi-select') return Array.isArray(value) ? value : fallback;
    if (question.type === 'yes-no' || question.type === 'confirm') return typeof value === 'boolean' || value === null ? value : fallback;
    return typeof value === 'string' || value === null ? value : fallback;
}

function initialAnswers(batch: AskUserBatch, processId: string): Record<string, QuestionState> {
    const draft = getAskUserDraft(processId, batch.batchId);
    return Object.fromEntries(batch.questions.map(question => {
        const fallback = defaultQuestionState(question);
        const saved = draft?.answers[question.questionId];
        if (!saved) return [question.questionId, fallback];
        return [question.questionId, {
            value: normalizeDraftValue(question, saved.value, fallback.value),
            customText: saved.customText,
            disposition: saved.disposition,
            note: saved.note,
        }];
    }));
}

function isAnswerComplete(question: AskUserQuestion, state: QuestionState): boolean {
    if (state.disposition !== 'answer') return true;
    if (question.type === 'textarea') return !textareaAnswerError(state.value);
    if (question.type === 'text') return typeof state.value === 'string' && state.value.trim().length > 0;
    if (question.type === 'select') {
        if (state.value === CUSTOM_OPTION_VALUE) return state.customText.trim().length > 0;
        return typeof state.value === 'string' && state.value.length > 0;
    }
    if (question.type === 'multi-select') return Array.isArray(state.value);
    return typeof state.value === 'boolean';
}

function answerFor(question: AskUserQuestion, state: QuestionState): string | string[] | boolean {
    if (question.type === 'select' && state.value === CUSTOM_OPTION_VALUE) {
        return state.customText.trim();
    }
    if (question.type === 'text' && typeof state.value === 'string') {
        return state.value.trim();
    }
    return state.value as string | string[] | boolean;
}

type AnswerInit = MessageInitShape<typeof AnswerSchema>;

/** A question's answer value as the proto Answer carries it: yes/no, options or text. */
function answerValue(value: string | string[] | boolean): AnswerInit {
    if (typeof value === 'boolean') return { yes: value };
    if (Array.isArray(value)) return { options: value };
    return { text: value };
}

function responseFor(question: AskUserQuestion, state: QuestionState): AnswerInit {
    if (state.disposition === 'skip') {
        return { questionId: question.questionId, skipped: true };
    }
    if (state.disposition === 'needs-context') {
        return { questionId: question.questionId, deferred: true, reason: 'needs-context', note: state.note.trim() };
    }
    return { questionId: question.questionId, ...answerValue(answerFor(question, state)) };
}

export function AskUserInline({ batch, processId, onAnswered, workspaceId }: AskUserInlineProps) {
    const cloneClient = useCocClient(workspaceId);
    const responseAcceptedRef = useRef(false);
    const submittingRef = useRef(false);
    const [answers, setAnswers] = useState<Record<string, QuestionState>>(() => initialAnswers(batch, processId));
    // Pasted secrets for `sensitive-input` questions. Kept apart from `answers`
    // so they never reach the draft store, and dropped once submit runs.
    const [secrets, setSecrets] = useState<Record<string, string>>({});
    const [submitting, setSubmitting] = useState(false);
    const [submitError, setSubmitError] = useState<string | null>(null);
    // A one-question batch is already framed by the outer card, so the nested
    // border/padding is pure noise; keep it only when questions need separating.
    const nestQuestionCards = batch.questions.length > 1;

    const updateQuestion = useCallback((questionId: string, patch: Partial<QuestionState>) => {
        setAnswers(prev => ({ ...prev, [questionId]: { ...prev[questionId], ...patch } }));
    }, []);

    useEffect(() => {
        pruneExpiredAskUserDrafts();
        clearOtherAskUserDraftsForProcess(processId, batch.batchId);
    }, [batch.batchId, processId]);

    useEffect(() => {
        if (!responseAcceptedRef.current) {
            setAskUserDraft(processId, batch.batchId, answers);
        }
    }, [answers, batch.batchId, processId]);

    const submissionDisabled = submitting || responseAcceptedRef.current;
    // A posted question set blocks nothing, so skipping all of it just closes the card.
    const dismissible = batch.questions.every(question => question.type !== 'sensitive-input');
    const canSubmitAll = batch.questions.every(question => question.type === 'sensitive-input'
        // Without the desktop bridge the question is reported unavailable.
        ? answers[question.questionId].disposition !== 'answer' || !canRunSensitiveInputSink(question) || !!secrets[question.questionId]
        : isAnswerComplete(question, answers[question.questionId]));

    const submitAll = useCallback(async (skipAll = false, picked?: AnswerInit) => {
        if (submittingRef.current || responseAcceptedRef.current || (!skipAll && !picked && !canSubmitAll)) {
            return;
        }
        submittingRef.current = true;
        setSubmitting(true);
        setSubmitError(null);
        try {
            const responses: AnswerInit[] = picked ? [picked] : [];
            for (const question of picked ? [] : batch.questions) {
                const state = answers[question.questionId];
                if (skipAll) {
                    responses.push({ questionId: question.questionId, skipped: true });
                } else if (question.type === 'sensitive-input' && state.disposition === 'answer') {
                    // The sink runs here; only its receipt goes to the server.
                    responses.push(canRunSensitiveInputSink(question)
                        ? { questionId: question.questionId, receipt: await runSensitiveInputSink(question, secrets[question.questionId] ?? '') }
                        : { questionId: question.questionId, skipped: true, reason: 'unavailable' });
                } else {
                    responses.push(responseFor(question, state));
                }
            }
            setSecrets({});
            await chatRpc(cloneClient).answerQuestion({ chatId: processId, batchId: batch.batchId, answers: responses });
            responseAcceptedRef.current = true;
            clearAskUserDraft(processId, batch.batchId);
            onAnswered(skipAll);
        } catch (err) {
            // 404: nothing waits for this batch any more (answered elsewhere or
            // cancelled), so close the card. Other failures keep it for a retry.
            if (err instanceof ConnectError && err.code === Code.NotFound) {
                responseAcceptedRef.current = true;
                clearAskUserDraft(processId, batch.batchId);
                onAnswered();
            } else {
                // The card and what was entered stay, so the user can send it again.
                const refusal = err instanceof ConnectError ? err.rawMessage : '';
                setSubmitError(refusal ? serverText(refusal) : tr('chat.theAnswerWasNotSent'));
            }
        } finally {
            setSecrets({});
            submittingRef.current = false;
            setSubmitting(false);
        }
    }, [answers, secrets, batch.batchId, batch.questions, canSubmitAll, onAnswered, processId, cloneClient]);

    const handleReplyKeyDown = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) {
            void submitAll();
        }
    };

    const [first] = batch.questions;
    if (first?.approval?.kind === 'project-access') {
        return (
            <ProjectAccessCard
                approval={first.approval}
                options={first.options ?? []}
                disabled={submissionDisabled}
                onAnswer={value => void submitAll(false, { questionId: first.questionId, ...answerValue(value) })}
            />
        );
    }

    return (
        <div className="mx-2 my-3 overflow-hidden rounded-md border border-[#5b4bdb]/30 bg-[#f0f6ff] dark:bg-[#1a2332] px-2.5 py-2 shadow-sm" data-testid="ask-user-inline">
            <div className="flex flex-wrap items-center gap-2 mb-1.5">
                <span className="text-xs">🤖</span>
                <p className="text-xs font-semibold text-[#1e1e1e] dark:text-[#e0e0e0]">{tr('chat.theAiNeedsYourInput')}</p>
                <p className="text-[11px] text-[#848484]">
                    {batch.questions.length === 1 ? tr('chat.n1Question') : tr('chat.countQuestions', { count: batch.questions.length })}
                </p>
                <div className="flex-1" />
                {submitting && <p className="text-[11px] text-[#848484]">{tr('chat.submitting')}</p>}
                <button
                    onClick={() => void submitAll(false)}
                    disabled={submissionDisabled || !canSubmitAll}
                    className="px-2.5 py-1 text-xs font-medium rounded bg-[#5b4bdb] text-white hover:bg-[#4a3bcc] disabled:opacity-50 transition-colors"
                    data-testid="ask-user-submit-all-btn"
                >
                    {batch.questions.length === 1 ? tr('chat.submit') : tr('chat.submitAll')}
                </button>
                <button
                    onClick={() => void submitAll(true)}
                    disabled={submissionDisabled}
                    className="px-1.5 py-1 text-xs text-[#848484] hover:text-[#1e1e1e] dark:hover:text-[#cccccc] transition-colors"
                    data-testid="ask-user-skip-all-btn"
                    title={dismissible ? tr('chat.closeTheseQuestionsWithoutAnsweringThe') : undefined}
                >
                    {dismissible ? tr('common.dismiss') : batch.questions.length === 1 ? tr('chat.skip') : tr('chat.skipAll')}
                </button>
            </div>
            {submitError && <p role="alert" className="mb-1.5 text-xs text-red-600 dark:text-red-400" data-testid="ask-user-submit-error">{submitError}</p>}

            <div className="space-y-2">
                {batch.questions.map((question, questionIndex) => {
                    const state = answers[question.questionId];
                    const isCustomSelected = question.type === 'select' && state.value === CUSTOM_OPTION_VALUE;
                    const inputDisabled = submissionDisabled || state.disposition !== 'answer';
                    return (
                        <div
                            key={question.questionId}
                            className={nestQuestionCards
                                ? 'rounded border border-[#d4d4d4]/70 dark:border-[#3e3e3e] bg-white/70 dark:bg-[#1e1e1e]/60 px-2 py-1.5'
                                : ''}
                            data-testid="ask-user-question"
                        >
                            <div className="flex items-start justify-between gap-2">
                                <div className="text-[13px] leading-5 text-[#1e1e1e] dark:text-[#e0e0e0] flex items-start gap-1.5 min-w-0">
                                    <span className="text-[#848484] shrink-0">{questionIndex + 1}.</span>
                                    <div className="min-w-0 flex-1">
                                        {question.approval ? (
                                            // The payload's question text repeats the command so a client that
                                            // ignores `approval` still shows it. Here the card owns the command, so
                                            // only the headline is kept — as plain text, since a command must never
                                            // be parsed as markdown.
                                            <p className="text-[13px] leading-5" data-testid="ask-user-approval-headline">
                                                {question.approval.kind === 'llm-tool'
                                                    ? tr('chat.allowToolToRun', { tool: serverText(question.approval.label) })
                                                    : question.approval.kind === 'dangerous-command' ? tr('chat.allowCommandToRun') : question.question.split('\n')[0]}
                                            </p>
                                        ) : (
                                            <AskUserMarkdown
                                                markdown={question.question}
                                                className="markdown-body ask-user-markdown min-w-0"
                                                data-testid="ask-user-question-markdown"
                                            />
                                        )}
                                        {question.approval?.kind === 'dangerous-command' && <DangerousCommandApprovalCard approval={question.approval} />}
                                        {question.approval?.kind === 'llm-tool' && <LlmToolApprovalCard approval={question.approval} />}
                                    </div>
                                </div>
                                {/* An approval prompt answers only through its three options. */}
                                {!question.approval && (
                                    <label className="shrink-0">
                                        <span className="sr-only">{tr('chat.responseTypeForQuestionQuestionIndex', { questionIndex: questionIndex + 1 })}</span>
                                        <select
                                            value={state.disposition}
                                            onChange={e => updateQuestion(question.questionId, { disposition: e.target.value as AskUserQuestionDisposition })}
                                            disabled={submissionDisabled}
                                            className="max-w-[9rem] cursor-pointer rounded border border-transparent bg-transparent px-1 py-0 text-[11px] text-[#848484] hover:border-[#d4d4d4] hover:text-[#1e1e1e] dark:hover:border-[#3e3e3e] dark:hover:text-[#cccccc] focus:outline-none focus:ring-2 focus:ring-[#5b4bdb]"
                                            data-testid="ask-user-question-disposition"
                                        >
                                            <option value="answer">{tr('chat.answer')}</option>
                                            <option value="skip">{tr('chat.skip')}</option>
                                            <option value="needs-context">{tr('chat.needContext')}</option>
                                        </select>
                                    </label>
                                )}
                            </div>

                    {state.disposition === 'skip' ? (
                        <p className="mt-1 ml-4 text-[11px] text-[#848484]">{tr('chat.thisQuestionWillBeSkipped')}</p>
                    ) : state.disposition === 'needs-context' ? (
                        <div className="mt-1 ml-4 space-y-1">
                            <p className="text-[11px] text-[#848484]">
                                {tr('chat.theAiShouldExplainTheMissing')}
                            </p>
                            <textarea
                                rows={2}
                                value={state.note}
                                onChange={e => updateQuestion(question.questionId, { note: e.target.value })}
                                disabled={submissionDisabled}
                                onKeyDown={handleReplyKeyDown}
                                maxLength={300}
                                placeholder={tr('chat.optionalNoteAboutWhatContextYou')}
                                className="w-full px-2 py-1 text-[13px] rounded border border-[#d4d4d4] dark:border-[#3e3e3e] bg-white dark:bg-[#1e1e1e] text-[#1e1e1e] dark:text-[#cccccc] focus:outline-none focus:ring-2 focus:ring-[#5b4bdb]"
                                data-testid="ask-user-deferred-note-input"
                            />
                        </div>
                    ) : (
                        <>
                            {question.type === 'select' && question.options && (
                                <div className="mt-1 ml-4 min-w-0">
                                    {question.options.map((opt, i) => (
                                        <label
                                            key={opt.value}
                                            title={question.approval && opt.description ? serverText(opt.description) : opt.description}
                                            className={optionRowClass(state.value === opt.value)}
                                        >
                                            <input
                                                type="radio"
                                                name={`ask-user-${question.questionId}`}
                                                value={opt.value}
                                                checked={state.value === opt.value}
                                                onChange={() => updateQuestion(question.questionId, { value: opt.value })}
                                                disabled={inputDisabled}
                                                className={OPTION_INPUT_CLASS}
                                            />
                                            <span className={OPTION_TEXT_CLASS}>
                                                <AskUserMarkdown
                                                    inline
                                                    markdown={question.approval ? serverText(opt.label) : opt.label}
                                                    className={OPTION_LABEL_CLASS}
                                                    data-testid="ask-user-option-label"
                                                />
                                                {i === question.recommended && <RecommendedBadge />}
                                                {opt.description && (
                                                    <AskUserMarkdown
                                                        inline
                                                        markdown={question.approval ? serverText(opt.description) : opt.description}
                                                        className={OPTION_DESCRIPTION_CLASS}
                                                        data-testid="ask-user-option-description"
                                                    />
                                                )}
                                            </span>
                                        </label>
                                    ))}
                                    {/* No free-text answer on an approval prompt: anything that is not one of the
                                        three option values is a deny on the server, so a text box would only invite an
                                        answer that silently blocks the command. */}
                                    {!question.approval && (
                                        <label className={optionRowClass(isCustomSelected)}>
                                            <input
                                                type="radio"
                                                name={`ask-user-${question.questionId}`}
                                                value={CUSTOM_OPTION_VALUE}
                                                checked={isCustomSelected}
                                                onChange={() => updateQuestion(question.questionId, { value: CUSTOM_OPTION_VALUE })}
                                                disabled={inputDisabled}
                                                className={OPTION_INPUT_CLASS}
                                                data-testid="ask-user-custom-radio"
                                            />
                                            <span className={OPTION_TEXT_CLASS}>
                                                <span className={OPTION_LABEL_CLASS}>{tr('chat.somethingElse')}</span>
                                            </span>
                                        </label>
                                    )}
                                    {isCustomSelected && (
                                        <input
                                            type="text"
                                            value={state.customText}
                                            onChange={e => updateQuestion(question.questionId, { customText: e.target.value })}
                                            disabled={inputDisabled}
                                            placeholder={tr('chat.typeYourAnswer')}
                                            autoFocus
                                            className="mt-1 w-full px-2 py-1 text-[13px] rounded border border-[#d4d4d4] dark:border-[#3e3e3e] bg-white dark:bg-[#1e1e1e] text-[#1e1e1e] dark:text-[#cccccc] focus:outline-none focus:ring-2 focus:ring-[#5b4bdb]"
                                            onKeyDown={handleReplyKeyDown}
                                            data-testid="ask-user-custom-input"
                                        />
                                    )}
                                </div>
                            )}

                            {question.type === 'multi-select' && question.options && (
                                <div className="mt-1 ml-4 min-w-0">
                                    {question.options.map((opt, i) => (
                                        <label
                                            key={opt.value}
                                            title={question.approval && opt.description ? serverText(opt.description) : opt.description}
                                            className={optionRowClass(Array.isArray(state.value) && state.value.includes(opt.value))}
                                        >
                                            <input
                                                type="checkbox"
                                                value={opt.value}
                                                checked={Array.isArray(state.value) && state.value.includes(opt.value)}
                                                onChange={e => {
                                                    const arr = Array.isArray(state.value) ? [...state.value] : [];
                                                    if (e.target.checked) arr.push(opt.value);
                                                    else {
                                                        const idx = arr.indexOf(opt.value);
                                                        if (idx >= 0) arr.splice(idx, 1);
                                                    }
                                                    updateQuestion(question.questionId, { value: arr });
                                                }}
                                                disabled={inputDisabled}
                                                className={OPTION_INPUT_CLASS}
                                            />
                                            <span className={OPTION_TEXT_CLASS}>
                                                <AskUserMarkdown
                                                    inline
                                                    markdown={question.approval ? serverText(opt.label) : opt.label}
                                                    className={OPTION_LABEL_CLASS}
                                                    data-testid="ask-user-option-label"
                                                />
                                                {i === question.recommended && <RecommendedBadge />}
                                                {opt.description && (
                                                    <AskUserMarkdown
                                                        inline
                                                        markdown={question.approval ? serverText(opt.description) : opt.description}
                                                        className={OPTION_DESCRIPTION_CLASS}
                                                        data-testid="ask-user-option-description"
                                                    />
                                                )}
                                            </span>
                                        </label>
                                    ))}
                                </div>
                            )}

                            {question.type === 'textarea' && (
                                <div className="mt-1 space-y-1">
                                    <textarea
                                        rows={4}
                                        value={typeof state.value === 'string' ? state.value : ''}
                                        ref={element => {
                                            if (element) {
                                                element.style.height = 'auto';
                                                element.style.height = `${Math.max(96, Math.min(336, element.scrollHeight))}px`;
                                            }
                                        }}
                                        onChange={e => updateQuestion(question.questionId, { value: e.target.value })}
                                        disabled={inputDisabled}
                                        aria-label={question.question}
                                        className="w-full resize-y overflow-y-auto px-2 py-1 text-[13px] leading-5 rounded border border-[#d4d4d4] dark:border-[#3e3e3e] bg-white dark:bg-[#1e1e1e] text-[#1e1e1e] dark:text-[#cccccc] focus:outline-none focus:ring-2 focus:ring-[#5b4bdb]"
                                        style={{ minHeight: 96, maxHeight: 336 }}
                                        onKeyDown={event => {
                                            if (event.ctrlKey || event.metaKey) handleReplyKeyDown(event);
                                        }}
                                        data-testid="ask-user-textarea-input"
                                    />
                                    {isDraftEdited(typeof state.value === 'string' ? state.value : '', question.defaultValue) && (
                                        <button type="button" disabled={inputDisabled}
                                            className="text-xs text-[#5b4bdb] hover:underline"
                                            onClick={() => updateQuestion(question.questionId, { value: initialValue(question) })}>
                                            {tr('chat.resetToDraft')}
                                        </button>
                                    )}
                                    {typeof state.value === 'string' && state.value.length > 0 && textareaAnswerError(state.value) && (
                                        <p role="alert" className="text-xs text-red-600">{textareaAnswerError(state.value)}</p>
                                    )}
                                </div>
                            )}

                            {question.type === 'text' && (
                                <input
                                    type="text"
                                    value={typeof state.value === 'string' ? state.value : ''}
                                    onChange={e => updateQuestion(question.questionId, { value: e.target.value })}
                                    disabled={inputDisabled}
                                    placeholder={tr('chat.typeYourAnswer')}
                                    className="mt-1 w-full px-2 py-1 text-[13px] rounded border border-[#d4d4d4] dark:border-[#3e3e3e] bg-white dark:bg-[#1e1e1e] text-[#1e1e1e] dark:text-[#cccccc] focus:outline-none focus:ring-2 focus:ring-[#5b4bdb]"
                                    onKeyDown={handleReplyKeyDown}
                                    data-testid="ask-user-text-input"
                                />
                            )}

                            {question.type === 'sensitive-input' && (canRunSensitiveInputSink(question) ? (
                                <div className="mt-1 space-y-1">
                                    <input
                                        type="password"
                                        value={secrets[question.questionId] ?? ''}
                                        onChange={e => setSecrets(prev => ({ ...prev, [question.questionId]: e.target.value }))}
                                        disabled={inputDisabled}
                                        autoComplete="off"
                                        spellCheck={false}
                                        maxLength={65536}
                                        placeholder={tr('chat.pasteCookiesForDomain', { domain: question.sinkArgs?.domain ?? tr('chat.theSite') })}
                                        aria-label={tr('chat.cookiesForDomain', { domain: question.sinkArgs?.domain ?? tr('chat.theSite') })}
                                        className="w-full px-2 py-1 text-[13px] font-mono rounded border border-[#d4d4d4] dark:border-[#3e3e3e] bg-white dark:bg-[#1e1e1e] text-[#1e1e1e] dark:text-[#cccccc] focus:outline-none focus:ring-2 focus:ring-[#5b4bdb]"
                                        onKeyDown={handleReplyKeyDown}
                                        data-testid="ask-user-sensitive-input"
                                    />
                                    <p className="text-[11px] text-[#848484]">
                                        {tr('chat.goesStraightToTheDesktopBrowser', { domain: question.sinkArgs?.domain })}
                                    </p>
                                </div>
                            ) : (
                                <p className="mt-1 ml-4 text-[11px] text-[#848484]" data-testid="ask-user-sensitive-unavailable">
                                    {tr('chat.openCoCDesktopToAnswerThis')}
                                </p>
                            ))}

                            {(question.type === 'yes-no' || question.type === 'confirm') && (
                                <div className="mt-1 ml-4 flex items-center gap-3">
                                    <label className="flex items-center gap-2 text-[13px] leading-5 text-[#1e1e1e] dark:text-[#cccccc] cursor-pointer">
                                        <input
                                            type="radio"
                                            name={`ask-user-${question.questionId}`}
                                            checked={state.value === true}
                                            onChange={() => updateQuestion(question.questionId, { value: true })}
                                            disabled={inputDisabled}
                                            className="accent-[#5b4bdb]"
                                            data-testid={question.type === 'yes-no' ? 'ask-user-yes-radio' : 'ask-user-confirm-radio'}
                                        />
                                        {question.type === 'yes-no' ? tr('common.yes') : tr('chat.confirm')}
                                    </label>
                                    <label className="flex items-center gap-2 text-[13px] leading-5 text-[#1e1e1e] dark:text-[#cccccc] cursor-pointer">
                                        <input
                                            type="radio"
                                            name={`ask-user-${question.questionId}`}
                                            checked={state.value === false}
                                            onChange={() => updateQuestion(question.questionId, { value: false })}
                                            disabled={inputDisabled}
                                            className="accent-[#5b4bdb]"
                                            data-testid={question.type === 'yes-no' ? 'ask-user-no-radio' : 'ask-user-cancel-radio'}
                                        />
                                        {question.type === 'yes-no' ? tr('common.no') : tr('common.cancel')}
                                    </label>
                                </div>
                            )}
                        </>
                    )}
                    </div>
                    );
                })}
            </div>
        </div>
    );
}
