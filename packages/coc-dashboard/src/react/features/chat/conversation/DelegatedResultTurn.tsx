/**
 * DelegatedResultTurn — a thread's result handed back to the chat that started
 * it. The server delivers it as a user turn holding review rules and the
 * result as JSON; that is for the model, so the transcript shows one quiet
 * line with the raw text behind a disclosure.
 */

import { SENTINEL_JOB_REVIEW_PREFIX } from '@plusplusoneplusplus/coc-client';

export interface DelegatedResult {
    /** The thread's title, when the result names one. */
    title: string | null;
}

/** The delegated result in a user turn's text, or null for an ordinary message. */
export function parseDelegatedResult(content: string | undefined): DelegatedResult | null {
    if (!content) return null;
    const at = content.indexOf(SENTINEL_JOB_REVIEW_PREFIX);
    if (at < 0) return null;
    const json = content.slice(at + SENTINEL_JOB_REVIEW_PREFIX.length).trim();
    try {
        const parsed = JSON.parse(json) as { title?: unknown };
        return { title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : null };
    } catch {
        return { title: null };
    }
}

export function DelegatedResultTurn({ result, content }: { result: DelegatedResult; content: string }) {
    return (
        <details className="group/result my-1 text-[12.5px] text-[#616161] dark:text-[#a0a0a0]" data-testid="delegated-result-turn">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 [&::-webkit-details-marker]:hidden">
                <span className="min-w-0 truncate">
                    Result from {result.title ? <span className="font-medium text-[#1e1e1e] dark:text-[#e0e0e0]">{result.title}</span> : 'a thread'}
                </span>
                <span aria-hidden="true">·</span>
                <span className="text-[#0078d4] group-open/result:hidden dark:text-[#3794ff]">View</span>
                <span className="hidden text-[#0078d4] group-open/result:inline dark:text-[#3794ff]">Hide</span>
            </summary>
            <pre className="mt-1.5 max-h-[320px] overflow-auto whitespace-pre-wrap break-words rounded-md bg-[#f6f6f6] p-2 text-[11.5px] leading-relaxed dark:bg-[#252526]"
                data-testid="delegated-result-raw">{content}</pre>
        </details>
    );
}
