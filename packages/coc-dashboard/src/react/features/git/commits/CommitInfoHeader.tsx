import type { GitCommitItem } from './commitListTypes';
import { CommitDetailIcon } from './CommitDetailIcon';
import { CommitHashPicker, type CommitPickerOptions } from './CommitHashPicker';
import { locale, tr } from '../../../../i18n';

/**
 * Toolbar identity: ellipsized title disclosure (full title in its name and tooltip) and SHA copy.
 * With `picker`, the short hash is its own commit-switching trigger beside an icon-only copy button.
 */
export function CommitInfoSummary({ commit, headerCollapsed, headerId, hashCopied, onToggle, onCopy, picker }: {
    commit: GitCommitItem;
    picker?: CommitPickerOptions;
    headerCollapsed: boolean;
    headerId: string;
    hashCopied: boolean;
    onToggle: () => void;
    onCopy: () => void;
}) {
    return (
        <>
            <button
                type="button"
                data-testid="commit-info-summary"
                className="git-review-title text-ink dark:text-[#ddd]"
                onClick={onToggle}
                aria-expanded={!headerCollapsed}
                aria-controls={headerId}
                title={headerCollapsed ? tr('git.subjectShowCommitDetails', { subject: commit.subject }) : tr('git.subjectHideCommitDetails', { subject: commit.subject })}
            >
                <CommitDetailIcon name={headerCollapsed ? 'down' : 'up'} />
                <span>{commit.subject}</span>
            </button>
            {picker && <CommitHashPicker hash={commit.hash} picker={picker} />}
            <button
                type="button"
                onClick={onCopy}
                className="git-review-icon"
                title={hashCopied ? tr('common.copiedExclaim') : tr('git.copyCommitHashHash', { hash: commit.hash })}
                aria-label={hashCopied ? tr('common.copiedExclaim') : tr('git.copyCommitHashHash', { hash: commit.hash.slice(0, 8) })}
                data-testid="commit-summary-copy-hash"
            >
                {!picker && <span className="git-review-hash git-review-md">{commit.hash.slice(0, 8)}</span>}
                <CommitDetailIcon name={hashCopied ? 'check' : 'copy'} />
            </button>
        </>
    );
}

/** Shared commit description and metadata, disclosed from the review toolbar title. */
export function CommitInfoHeader({ commit, fileCount, headerCollapsed, headerId, hashCopied, onToggle, onCopy }: {
    commit: GitCommitItem;
    fileCount: number;
    headerCollapsed: boolean;
    headerId: string;
    hashCopied: boolean;
    onToggle: () => void;
    onCopy: () => void;
}) {
    const formattedDate = commit.date ? new Date(commit.date).toLocaleString(locale) : '';
    return (
        <div className="shrink-0 min-w-0" style={{ maxHeight: '40vh', overflow: 'auto' }}>
            <div
                id={headerId}
                hidden={headerCollapsed}
                className="border-b border-line dark:border-line-dark"
            >
                <div className="px-4 py-3 bg-white dark:bg-panel-dark" data-testid="commit-info-header">
                    <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2" data-testid="commit-info-title-row">
                        <div className="min-w-0 flex-1 text-base font-semibold leading-snug text-ink dark:text-[#ddd] break-words" data-testid="commit-info-subject">
                            {commit.subject}
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                            <button
                                type="button"
                                onClick={onCopy}
                                className="inline-flex items-center gap-2 rounded border border-line dark:border-line-dark bg-[#f7f8fa] dark:bg-[#2d2d30] px-1.5 py-0.5 min-h-7 font-mono text-[11px] text-accent dark:text-accent-dark hover:bg-black/[0.04] dark:hover:bg-white/[0.06] focus-visible:ring-2 focus-visible:ring-accent"
                                title={hashCopied ? tr('common.copiedExclaim') : tr('git.copyCommitHash')}
                                aria-label={hashCopied ? tr('common.copiedExclaim') : tr('git.copyCommitHash')}
                                data-testid="commit-info-copy-hash"
                            >
                                <span data-testid="commit-info-hash">{commit.hash.slice(0, 8)}</span>
                                <CommitDetailIcon name={hashCopied ? 'check' : 'copy'} />
                                {hashCopied && <span role="status" className="sr-only">{tr('common.copiedExclaim')}</span>}
                            </button>
                            <button
                                type="button"
                                data-testid="commit-info-collapse-btn"
                                onClick={onToggle}
                                className="inline-flex h-7 w-7 items-center justify-center rounded text-ink-soft dark:text-ink-dark-faint hover:bg-black/[0.06] dark:hover:bg-white/[0.08] focus-visible:ring-2 focus-visible:ring-accent"
                                title={tr('git.hideCommitDetails')}
                                aria-label={tr('git.hideCommitDetails')}
                                aria-expanded={true}
                                aria-controls={headerId}
                            >
                                <CommitDetailIcon name="up" />
                            </button>
                        </div>
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ink-soft dark:text-[#aaa]" data-testid="commit-info-meta-row">
                        <span className="font-medium text-ink dark:text-ink-dark" data-testid="commit-info-author">{commit.author}</span>
                        <span data-testid="commit-info-date">{formattedDate}</span>
                        {fileCount > 0 && <span data-testid="commit-info-file-count">{tr('git.countFilesChanged', { count: fileCount })}</span>}
                    </div>
                    {(commit.authorEmail || commit.parentHashes.length > 0 || commit.body) && (
                        <div className="mt-3 border-t border-[#ececec] dark:border-line-dark pt-2" data-testid="commit-info-details">
                            <div className="flex flex-wrap gap-x-5 gap-y-1 text-[11px] text-ink-soft dark:text-ink-dark-faint">
                                {commit.authorEmail && <span className="break-all" data-testid="commit-info-email">{tr('git.authorAuthorEmail', { authorEmail: commit.authorEmail })}</span>}
                                {commit.parentHashes.length > 0 && (
                                    <span data-testid="commit-info-parents">{commit.parentHashes.length === 1 ? tr('git.parent') : tr('git.parents')}: <span className="font-mono">{commit.parentHashes.map(p => p.slice(0, 7)).join(', ')}</span></span>
                                )}
                            </div>
                            {commit.body && (
                                <div className="mt-2" data-testid="commit-info-body">
                                    <pre className="text-[11px] text-ink dark:text-ink-dark whitespace-pre-wrap break-words font-sans leading-relaxed m-0">{commit.body}</pre>
                                </div>
                            )}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}
