import React from 'react';
import type { DiffViewMode } from '../hooks/useDiffViewMode';
import { useDiffWordWrap } from '../hooks/useDiffWordWrap';
import { DIFF_TOOLBAR_NARROW_HIDDEN } from './diffToolbarClasses';
import { tr } from '../../../../i18n';

interface ToggleOption<T extends string> {
    value: T;
    icon: string;
    label: string;
    title: string;
}

interface DiffToolbarToggleProps<T extends string> {
    value: T;
    onChange: (value: T) => void;
    /** Exactly two options; the button shows the current one and flips to the other. */
    buttons: [ToggleOption<T>, ToggleOption<T>];
    testId: string;
}

/** One button that shows the current option and switches to the other on click. */
function DiffToolbarToggle<T extends string>({ value, onChange, buttons, testId }: DiffToolbarToggleProps<T>) {
    const current = buttons[0].value === value ? buttons[0] : buttons[1];
    const next = current === buttons[0] ? buttons[1] : buttons[0];
    const title = tr('git.titleSwitchToLabel', { title: current.title, label: next.label });
    return (
        <button
            type="button"
            onClick={() => onChange(next.value)}
            aria-label={title}
            title={title}
            data-testid={testId}
            data-value={current.value}
            className={[
                'inline-flex items-center whitespace-nowrap shrink-0 rounded border border-[#d0d7de] dark:border-[#30363d] px-2 py-0.5 text-xs transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#5b4bdb]',
                'bg-white dark:bg-[#161b22] text-[#1f2328] dark:text-[#c9d1d9] hover:bg-[#f3f4f6] dark:hover:bg-[#21262d]',
            ].join(' ')}
        >
            <span aria-hidden="true">{current.icon}</span>
            <span className={`ml-1 ${DIFF_TOOLBAR_NARROW_HIDDEN}`} data-testid={`${testId}-label`}>{current.label}</span>
        </button>
    );
}

/**
 * Icon-only toolbar button, VS Code style: a 24px square with a 16px line icon, matching the hunk navigation buttons
 * beside it.
 */
const DIFF_ICON_BUTTON_BASE = 'inline-flex items-center justify-center w-6 h-6 shrink-0 rounded transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#5b4bdb]';
const DIFF_ICON_BUTTON_IDLE = 'text-[#616161] dark:text-[#999] hover:bg-black/[0.06] dark:hover:bg-white/[0.08] hover:text-[#1f2328] dark:hover:text-[#e6edf3]';
const DIFF_ICON_BUTTON_ACTIVE = 'bg-[#5b4bdb]/15 text-[#4a3bcc] dark:bg-[#8577f5]/20 dark:text-[#79c0ff] hover:bg-[#5b4bdb]/25 dark:hover:bg-[#8577f5]/30';

function DiffIcon({ children }: { children: React.ReactNode }) {
    return (
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
            {children}
        </svg>
    );
}

/** One pane with stacked lines: a single interleaved (unified) diff. */
export function UnifiedViewIcon() {
    return (
        <DiffIcon>
            <rect x="2" y="2.5" width="12" height="11" rx="1" />
            <path d="M4.5 5.5h7M4.5 8h7M4.5 10.5h7" />
        </DiffIcon>
    );
}

/** Two panes split down the middle: original and modified side by side. */
export function SplitViewIcon() {
    return (
        <DiffIcon>
            <rect x="2" y="2.5" width="12" height="11" rx="1" />
            <path d="M8 2.5v11" />
        </DiffIcon>
    );
}

/** Lines with a return arrow, like VS Code's word-wrap codicon. */
export function WordWrapIcon() {
    return (
        <DiffIcon>
            <path d="M2.5 4h11M2.5 8h8.5a2 2 0 0 1 0 4H8M2.5 12h3" />
            <path d="M9.5 10.5 8 12l1.5 1.5" />
        </DiffIcon>
    );
}

interface DiffViewToggleProps {
    mode: DiffViewMode;
    onChange: (mode: DiffViewMode) => void;
}

const VIEW_LABELS: Record<DiffViewMode, string> = { unified: tr('git.unifiedView'), split: tr('git.sideBySideView') };

/** Icon button for unified vs side-by-side. */
export function DiffViewToggle({ mode, onChange }: DiffViewToggleProps) {
    const next: DiffViewMode = mode === 'split' ? 'unified' : 'split';
    const title = tr('git.viewLabelsSwitchToViewLabels2', { VIEW_LABELS: VIEW_LABELS[mode], VIEW_LABELS2: VIEW_LABELS[next].toLowerCase() });
    const split = mode === 'split';
    return (
        <button
            type="button"
            onClick={() => onChange(next)}
            aria-label={title}
            title={title}
            data-testid="diff-view-toggle"
            data-value={mode}
            className={[DIFF_ICON_BUTTON_BASE, split ? DIFF_ICON_BUTTON_ACTIVE : DIFF_ICON_BUTTON_IDLE].join(' ')}
        >
            {split ? <SplitViewIcon /> : <UnifiedViewIcon />}
        </button>
    );
}

export type MarkdownDiffMode = 'source' | 'rendered';

/** Markdown files only: case-insensitive `.md` / `.markdown`. */
export function isMarkdownDiffPath(filePath: string): boolean {
    return /\.(md|markdown)$/i.test(filePath);
}

interface MarkdownDiffModeToggleProps {
    mode: MarkdownDiffMode;
    onChange: (mode: MarkdownDiffMode) => void;
}

const MARKDOWN_BUTTONS: [ToggleOption<MarkdownDiffMode>, ToggleOption<MarkdownDiffMode>] = [
    { value: 'source',   icon: '</>', label: tr('git.source'), title: tr('git.markdownSourceDiff') },
    { value: 'rendered', icon: '¶', label: tr('git.rendered'), title: tr('git.renderedMarkdownDiff') },
];

/** Source / Rendered toggle for markdown file diffs. */
export function MarkdownDiffModeToggle({ mode, onChange }: MarkdownDiffModeToggleProps) {
    return (
        <DiffToolbarToggle
            value={mode}
            onChange={onChange}
            buttons={MARKDOWN_BUTTONS}
            testId="markdown-diff-mode-toggle"
        />
    );
}

/** Shared, keyboard-accessible toggle for Monaco's original and modified panes. */
export function DiffWordWrapToggle() {
    const [enabled, setEnabled] = useDiffWordWrap();
    return (
        <button
            type="button"
            aria-label={tr('git.wordWrap')}
            aria-pressed={enabled}
            title={enabled ? tr('git.wordWrapOnClickToTurn') : tr('git.wordWrapOffClickToTurn')}
            onClick={() => setEnabled(!enabled)}
            data-testid="diff-word-wrap-toggle"
            className={[DIFF_ICON_BUTTON_BASE, enabled ? DIFF_ICON_BUTTON_ACTIVE : DIFF_ICON_BUTTON_IDLE].join(' ')}
        >
            <WordWrapIcon />
        </button>
    );
}
