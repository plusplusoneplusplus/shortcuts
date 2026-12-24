/**
 * What a question card leaves behind once it is settled, like the Claude app's: the question and only the chosen
 * option, with its description and a tick. Shared by `ask_user` cards, a thread's questions in the project chat and
 * decision cards.
 */

import type { ReactNode } from 'react';
import { AskUserMarkdown } from './AskUserMarkdown';

export interface AnsweredPick {
    label: ReactNode;
    description?: string;
}

/** One settled question of a card. */
export function AnsweredQuestion({ question, picks, muted, note, testId, answerTestId, answerData }: {
    question: string;
    /** The chosen options, or the typed answer as one pick. */
    picks: AnsweredPick[];
    /** Settled without an answer (skipped, closed): no tick, quiet text. */
    muted?: boolean;
    note?: ReactNode;
    testId?: string;
    answerTestId?: string;
    answerData?: Record<`data-${string}`, string>;
}) {
    return (
        <div data-testid={testId}>
            <AskUserMarkdown
                markdown={question}
                className="markdown-body ask-user-markdown min-w-0 px-2.5 pb-1.5 pt-1 text-[13.5px] leading-5 text-[#6b6b6b] dark:text-[#a8a8a8]"
            />
            <div className="flex flex-col gap-1" data-testid={answerTestId} {...answerData}>
                {picks.map((pick, index) => (
                    <div key={index} className="flex items-center gap-3 rounded-xl bg-[#ececec] px-2.5 py-2 dark:bg-[#303030]">
                        <div className="min-w-0 flex-1 break-words">
                            <div className={muted
                                ? 'text-[13.5px] text-[#6b6b6b] dark:text-[#a8a8a8]'
                                : 'text-[13.5px] font-semibold text-[#1e1e1e] dark:text-[#f0f0f0]'}>{pick.label}</div>
                            {pick.description && <div className="mt-0.5 whitespace-pre-line text-[12.5px] text-[#6b6b6b] dark:text-[#a8a8a8]">{pick.description}</div>}
                            {note}
                        </div>
                        {!muted && (
                            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"
                                className="shrink-0 text-[#6b6b6b] dark:text-[#c8c8c8]" data-testid="answered-tick" aria-hidden>
                                <path d="M3 8.5l3.2 3.5L13 4" />
                            </svg>
                        )}
                    </div>
                ))}
            </div>
        </div>
    );
}

export function AnsweredCard({ children, testId, state }: { children: ReactNode; testId: string; state?: string }) {
    return (
        <div data-testid={testId} data-state={state}
            className="my-2 flex w-full max-w-[640px] flex-col gap-2.5 rounded-2xl border border-[#e3e3e3] bg-[#f7f7f7] p-1.5 dark:border-[#333] dark:bg-[#212121]">
            {children}
        </div>
    );
}
