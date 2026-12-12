/**
 * AskUserMarkdown — AI-supplied markdown inside the AskUserInline form, through
 * the shared safe renderer (`shared/markdown/safeMarkdown.ts`). Use `inline`
 * for short labels/descriptions and the default block mode for the question
 * body (which may contain lists, code, etc.).
 */

import { useMemo } from 'react';
import { renderSafeMarkdown, renderSafeMarkdownInline } from '../../../shared/markdown/safeMarkdown';

export interface AskUserMarkdownProps {
    markdown: string;
    /** When true, render inline-only (no <p>/<ul>/<ol>) inside a <span>. */
    inline?: boolean;
    className?: string;
    'data-testid'?: string;
}

export function AskUserMarkdown({ markdown, inline, className, ...rest }: AskUserMarkdownProps) {
    const html = useMemo(
        () => (inline ? renderSafeMarkdownInline(markdown) : renderSafeMarkdown(markdown)),
        [markdown, inline],
    );
    if (inline) {
        return (
            <span
                className={className}
                data-testid={rest['data-testid']}
                dangerouslySetInnerHTML={{ __html: html }}
            />
        );
    }
    return (
        <div
            className={className}
            data-testid={rest['data-testid']}
            dangerouslySetInnerHTML={{ __html: html }}
        />
    );
}
