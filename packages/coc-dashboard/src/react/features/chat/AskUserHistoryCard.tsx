import { useState } from 'react';
import { isRecord } from '../../utils/typeGuards';
import { AnsweredCard, AnsweredQuestion, type AnsweredPick } from './AnsweredCard';
import { AskUserMarkdown } from './AskUserMarkdown';
import { tr } from '../../../i18n';

interface AskUserOption {
    value: string;
    label: string;
    description?: string;
}

interface AskUserHistoryQuestion {
    questionId?: string;
    question: string;
    type: string;
    options?: AskUserOption[];
    defaultValue?: unknown;
}

interface AskUserHistoryAnswer {
    questionId?: string;
    answer?: unknown;
    skipped?: boolean;
    edited?: boolean;
    deferred?: boolean;
    reason?: string;
    note?: string;
}

export interface AskUserHistoryToolCall {
    id?: string;
    toolName?: string;
    name?: string;
    args?: unknown;
    result?: unknown;
    status?: string;
}

function normalizeOption(value: unknown): AskUserOption | null {
    if (!isRecord(value)) return null;
    const optionValue = typeof value.value === 'string' ? value.value : '';
    if (!optionValue) return null;
    return {
        value: optionValue,
        label: typeof value.label === 'string' && value.label ? value.label : optionValue,
        ...(typeof value.description === 'string' && value.description ? { description: value.description } : {}),
    };
}

function normalizeQuestion(value: unknown): AskUserHistoryQuestion | null {
    if (!isRecord(value) || typeof value.question !== 'string' || !value.question.trim()) {
        return null;
    }
    const options = Array.isArray(value.options)
        ? value.options.map(normalizeOption).filter((opt): opt is AskUserOption => opt !== null)
        : undefined;
    return {
        ...(typeof value.questionId === 'string' && value.questionId ? { questionId: value.questionId } : {}),
        question: value.question,
        type: typeof value.type === 'string' && value.type ? value.type : 'text',
        ...(options && options.length > 0 ? { options } : {}),
        ...(value.defaultValue !== undefined ? { defaultValue: value.defaultValue } : {}),
    };
}

function getAskUserArgs(toolCall: AskUserHistoryToolCall): Record<string, unknown> | null {
    const args = toolCall.args;
    if (!isRecord(args)) return null;
    if (isRecord(args.arguments) && (Array.isArray(args.arguments.questions) || typeof args.arguments.question === 'string')) {
        return args.arguments;
    }
    return args;
}

export function getAskUserHistoryQuestions(toolCall: AskUserHistoryToolCall): AskUserHistoryQuestion[] {
    const args = getAskUserArgs(toolCall);
    if (!args) return [];
    if (Array.isArray(args.questions)) {
        return args.questions.map(normalizeQuestion).filter((question): question is AskUserHistoryQuestion => question !== null);
    }
    if (typeof args.question === 'string' && args.question.trim()) {
        return [{
            question: args.question,
            type: typeof args.type === 'string' && args.type ? args.type : 'text',
        }];
    }
    return [];
}

function parseAnswers(result: unknown): AskUserHistoryAnswer[] {
    let parsed = result;
    if (typeof result === 'string') {
        if (!result.trim()) return [];
        try {
            parsed = JSON.parse(result);
        } catch {
            return [];
        }
    }
    if (Array.isArray(parsed)) {
        return parsed.filter(isRecord).map((answer) => ({
            ...(typeof answer.questionId === 'string' && answer.questionId ? { questionId: answer.questionId } : {}),
            ...(answer.answer !== undefined ? { answer: answer.answer } : {}),
            ...(typeof answer.edited === 'boolean' ? { edited: answer.edited } : {}),
            ...(typeof answer.skipped === 'boolean' ? { skipped: answer.skipped } : {}),
            ...(typeof answer.deferred === 'boolean' ? { deferred: answer.deferred } : {}),
            ...(typeof answer.reason === 'string' && answer.reason ? { reason: answer.reason } : {}),
            ...(typeof answer.note === 'string' && answer.note ? { note: answer.note } : {}),
        }));
    }
    if (isRecord(parsed) && Array.isArray(parsed.answers)) {
        return parseAnswers(parsed.answers);
    }
    return [];
}

/**
 * `ask_user` posts its card and returns `{ status: 'posted' }` without the
 * answers; they arrive later as a new user message.
 */
function isPostedResult(result: unknown): boolean {
    let parsed = result;
    if (typeof result === 'string') {
        try { parsed = JSON.parse(result); } catch { return false; }
    }
    return isRecord(parsed) && parsed.status === 'posted';
}

interface AskUserClosedQuestion {
    questionId: string;
    question: string;
    answer?: string;
}

/**
 * What an `ask_user` `close` call settled: questions the user answered in the chat instead of on the card (with their
 * answer), or that no longer matter. Null for any other call or before the result arrives.
 */
export function getAskUserClosedQuestions(toolCall: AskUserHistoryToolCall): AskUserClosedQuestion[] | null {
    let parsed = toolCall.result;
    if (typeof parsed === 'string') {
        try { parsed = JSON.parse(parsed); } catch { return null; }
    }
    if (!isRecord(parsed) || parsed.status !== 'closed' || !Array.isArray(parsed.closed)) return null;
    return parsed.closed.filter(isRecord).flatMap(item => typeof item.questionId === 'string' && typeof item.question === 'string'
        ? [{
            questionId: item.questionId,
            question: item.question,
            ...(typeof item.answer === 'string' && item.answer ? { answer: item.answer } : {}),
        }]
        : []);
}

export function hasAskUserHistory(toolCall: AskUserHistoryToolCall): boolean {
    const name = toolCall.toolName ?? toolCall.name;
    if (name !== 'ask_user') return false;
    if (getAskUserClosedQuestions(toolCall)?.length) return true;
    if (getAskUserHistoryQuestions(toolCall).length === 0) return false;
    return toolCall.status === 'completed' || toolCall.result !== undefined;
}

function answerForQuestion(
    question: AskUserHistoryQuestion,
    questionIndex: number,
    answers: AskUserHistoryAnswer[],
): AskUserHistoryAnswer | undefined {
    if (question.questionId) {
        const byId = answers.find(answer => answer.questionId === question.questionId);
        if (byId) return byId;
    }
    return answers[questionIndex];
}

/** The options an answer chose, or its text when it was typed. */
function picksOf(question: AskUserHistoryQuestion, answer: unknown): AnsweredPick[] {
    if (answer === undefined || answer === null) return [{ label: tr('chat.noAnswerRecorded') }];
    if (Array.isArray(answer)) {
        return answer.length === 0 ? [{ label: tr('chat.noSelections') }] : answer.flatMap(item => picksOf(question, item));
    }
    const said = String(answer).toLowerCase();
    if (typeof answer === 'boolean' || ((question.type === 'confirm' || question.type === 'yes-no') && /^(yes|no|true|false)$/.test(said))) {
        const yes = said === 'yes' || said === 'true';
        if (question.type === 'confirm') return [{ label: yes ? tr('chat.confirm') : tr('common.cancel') }];
        return [{ label: yes ? tr('common.yes') : tr('common.no') }];
    }
    if (typeof answer !== 'string') return [{ label: typeof answer === 'number' ? String(answer) : JSON.stringify(answer) }];
    // An answer given in the chat names the option by its label.
    const option = question.options?.find(opt => opt.value === answer) ?? question.options?.find(opt => opt.label === answer);
    return [option
        ? { label: <AskUserMarkdown inline markdown={option.label} />, description: option.description }
        : { label: <span className="whitespace-pre-wrap font-normal">{answer}</span> }];
}

function DraftAnswer({ text }: { text: string }) {
    const [expanded, setExpanded] = useState(false);
    const long = text.split('\n').length > 6;
    return <>
        <pre className="whitespace-pre-wrap break-words font-[inherit]" style={!expanded && long ? { maxHeight: '9em', overflow: 'hidden' } : undefined}>{text}</pre>
        {long && <button type="button" className="text-xs text-[#5b4bdb] hover:underline" aria-expanded={expanded}
            onClick={() => setExpanded(value => !value)}>{expanded ? tr('common.showLess') : tr('common.showMore')}</button>}
    </>;
}

function AskUserClosedCard({ closed }: { closed: AskUserClosedQuestion[] }) {
    return (
        <AnsweredCard testId="ask-user-closed-card">
            {closed.map(item => (
                <AnsweredQuestion
                    key={item.questionId}
                    testId="ask-user-closed-question"
                    question={item.question}
                    muted={item.answer === undefined}
                    picks={[item.answer !== undefined
                        ? { label: item.answer, description: tr('chat.answeredInChat') }
                        : { label: tr('chat.noLongerNeeded') }]}
                />
            ))}
        </AnsweredCard>
    );
}

/** A posted card nobody has answered: its questions and their choices. */
function AskUserPostedCard({ questions, callId }: { questions: AskUserHistoryQuestion[]; callId?: string }) {
    return (
        <div
            className="mx-0 my-1.5 rounded-md border border-[#5b4bdb]/25 bg-[#f8fbff] dark:bg-[#17202b] px-2.5 py-2 shadow-sm"
            data-testid="ask-user-history-card"
        >
            <div className="flex items-center gap-2 mb-1.5">
                <span className="text-xs font-semibold text-[#5b4bdb] dark:text-[#79c0ff]" aria-hidden="true">Q</span>
                <p className="text-xs font-semibold text-[#1e1e1e] dark:text-[#e0e0e0]">{tr('chat.askedUser')}</p>
                <span
                    className="rounded-full bg-[#e5e2fb] dark:bg-[#17324d] px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-[#5b4bdb] dark:text-[#79c0ff]"
                    data-testid="ask-user-history-status"
                >
                    {tr('chat.sent')}
                </span>
                <p className="text-[11px] text-[#848484]">
                    {questions.length === 1 ? tr('chat.n1Question') : tr('chat.countQuestions', { count: questions.length })}
                </p>
            </div>

            <div className="space-y-1.5">
                {questions.map((question, index) => (
                    <div
                        key={question.questionId ?? `${callId ?? 'ask-user'}-${index}`}
                        className={questions.length > 1
                            ? 'rounded border border-[#d4d4d4]/70 dark:border-[#3e3e3e] bg-white/75 dark:bg-[#1e1e1e]/65 px-2 py-1.5'
                            : ''}
                        data-testid="ask-user-history-question"
                    >
                        <div className="flex items-start gap-1.5 text-[13px] leading-5 text-[#1e1e1e] dark:text-[#e0e0e0]">
                            {questions.length > 1 && <span className="shrink-0 text-[#848484]">{index + 1}.</span>}
                            <AskUserMarkdown markdown={question.question} className="markdown-body ask-user-markdown min-w-0 flex-1" />
                        </div>

                        {question.options && question.options.length > 0 && (
                            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-[#848484]" data-testid="ask-user-history-options">
                                <span className="text-[10px] font-medium uppercase tracking-wide">{tr('chat.options')}</span>
                                {question.options.map(option => (
                                    <span
                                        key={option.value}
                                        className="rounded-full border border-[#d4d4d4] dark:border-[#3e3e3e] px-1.5 py-0 text-[11px] leading-5 text-[#4b5563] dark:text-[#b8b8b8]"
                                        title={option.description}
                                    >
                                        <AskUserMarkdown inline markdown={option.label} />
                                    </span>
                                ))}
                            </div>
                        )}
                    </div>
                ))}
            </div>
        </div>
    );
}

export function AskUserHistoryCard({ toolCall }: { toolCall: AskUserHistoryToolCall }) {
    const closed = getAskUserClosedQuestions(toolCall);
    if (closed?.length) return <AskUserClosedCard closed={closed} />;
    const questions = getAskUserHistoryQuestions(toolCall);
    if (questions.length === 0) return null;
    if (isPostedResult(toolCall.result)) return <AskUserPostedCard questions={questions} callId={toolCall.id} />;

    const answers = parseAnswers(toolCall.result);
    return (
        <AnsweredCard testId="ask-user-history-card">
            {questions.map((question, index) => {
                const answer = answerForQuestion(question, index, answers);
                const skipped = answer?.skipped === true;
                const deferred = answer?.deferred === true || answer?.reason === 'needs-context';
                const draft = question.type === 'textarea' && !skipped && !deferred && typeof answer?.answer === 'string' ? answer.answer : undefined;
                const picks = skipped ? [{ label: tr('chat.questionSkipped') }]
                    : deferred ? [{ label: tr('chat.needMoreContext') }]
                    : draft !== undefined ? [{ label: <div className="font-normal"><DraftAnswer text={draft} /></div> }]
                    : picksOf(question, answer?.answer);
                return (
                    <AnsweredQuestion
                        key={question.questionId ?? `${toolCall.id ?? 'ask-user'}-${index}`}
                        testId="ask-user-history-question"
                        answerTestId="ask-user-history-answer"
                        answerData={{ 'data-skipped': String(skipped), 'data-deferred': String(deferred) }}
                        question={question.question}
                        picks={picks}
                        muted={skipped || deferred || answer?.answer === undefined}
                        note={deferred && answer?.note
                            ? <p className="mt-1 text-[12px] text-[#6b6b6b] dark:text-[#a8a8a8]" data-testid="ask-user-history-deferred-note">{tr('chat.noteNote', { note: answer.note })}</p>
                            : draft !== undefined && typeof answer?.edited === 'boolean'
                                ? <span className="mt-1 inline-block text-[12px] text-[#6b6b6b] dark:text-[#a8a8a8]">{answer.edited ? tr('chat.edited') : tr('chat.sentAsDrafted')}</span>
                                : undefined}
                    />
                );
            })}
        </AnsweredCard>
    );
}
