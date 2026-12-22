import { formatTimestamp } from './pr-utils';
import { tr } from '../../../i18n';

export interface PrCommitRow {
    sha: string;
    shortSha?: string;
    title: string;
    message?: string;
    author?: {
        displayName?: string;
        email?: string;
    };
    authoredAt?: string | Date;
    committedAt?: string | Date;
    url?: string;
}

interface PrCommitTableProps {
    rows: PrCommitRow[];
    loading?: boolean;
    error?: string | null;
}

export function PrCommitTable({ rows, loading = false, error = null }: PrCommitTableProps) {
    return (
        <div
            className="overflow-hidden rounded-[5px] border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-900"
            data-testid="pr-commit-table"
        >
            <header className="flex min-h-[30px] items-center justify-between gap-1.5 border-b border-gray-200 bg-gray-50 px-2 py-1 dark:border-gray-700 dark:bg-gray-800/60">
                <h2 className="m-0 text-[13px] font-semibold leading-tight text-gray-900 dark:text-gray-100">
                    {tr('pullRequests.commits')}
                </h2>
                <span className="text-[11px] text-gray-500 dark:text-gray-400">
                    {loading ? tr('common.loadingDots') : tr('pullRequests.countTotal', { count: rows.length })}
                </span>
            </header>
            {error && (
                <div
                    className="border-b border-red-200 bg-red-50 px-2 py-1.5 text-[11px] text-red-700 dark:border-red-700 dark:bg-red-900/30 dark:text-red-200"
                    data-testid="pr-commits-error"
                >
                    {tr('pullRequests.failedToLoadCommitsError', { error })}
                </div>
            )}
            <div className="overflow-x-auto">
                <table className="w-full border-collapse text-[12px]">
                    <thead>
                        <tr className="bg-gray-50 dark:bg-gray-800/60">
                            <th className="border-b border-gray-200 px-[7px] py-[5px] text-left text-[11px] font-semibold uppercase tracking-normal text-gray-500 dark:border-gray-700 dark:text-gray-400">
                                {tr('pullRequests.commit')}
                            </th>
                            <th className="border-b border-gray-200 px-[7px] py-[5px] text-left text-[11px] font-semibold uppercase tracking-normal text-gray-500 dark:border-gray-700 dark:text-gray-400">
                                {tr('pullRequests.author')}
                            </th>
                            <th className="border-b border-gray-200 px-[7px] py-[5px] text-left text-[11px] font-semibold uppercase tracking-normal text-gray-500 dark:border-gray-700 dark:text-gray-400">
                                {tr('pullRequests.date')}
                            </th>
                            <th className="border-b border-gray-200 px-[7px] py-[5px] text-left text-[11px] font-semibold uppercase tracking-normal text-gray-500 dark:border-gray-700 dark:text-gray-400">
                                {tr('pullRequests.hash')}
                            </th>
                        </tr>
                    </thead>
                    <tbody>
                        {!loading && rows.length === 0 && (
                            <tr>
                                <td
                                    colSpan={4}
                                    className="px-[7px] py-4 text-center text-[12px] text-gray-500 dark:text-gray-400"
                                    data-testid="pr-commits-empty"
                                >
                                    {tr('pullRequests.noCommitsFound')}
                                </td>
                            </tr>
                        )}
                        {rows.map((row, index) => {
                            const sha = row.sha ?? '';
                            const shortSha = row.shortSha || (sha ? sha.slice(0, 7) : '');
                            const label = row.title || shortSha || sha || '(commit)';
                            return (
                                <tr
                                    key={sha || `commit-${index}`}
                                    className="border-b border-gray-100 last:border-0 dark:border-gray-800"
                                    data-testid="pr-commit-row"
                                >
                                    <td className="px-[7px] py-[5px] align-top text-[12px] text-gray-800 dark:text-gray-200">
                                        {row.url ? (
                                            <a
                                                href={row.url}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                className="font-medium text-blue-600 hover:underline dark:text-blue-400"
                                            >
                                                {label}
                                            </a>
                                        ) : (
                                            <span className="font-medium">{label}</span>
                                        )}
                                    </td>
                                    <td className="px-[7px] py-[5px] align-top text-[11px] text-gray-600 dark:text-gray-300">
                                        {row.author?.displayName || row.author?.email || tr('common.unknown')}
                                    </td>
                                    <td className="px-[7px] py-[5px] align-top text-[11px] text-gray-500 dark:text-gray-400">
                                        {formatCommitDate(row.committedAt ?? row.authoredAt)}
                                    </td>
                                    <td className="px-[7px] py-[5px] align-top font-mono text-[11px] tabular-nums text-gray-500 dark:text-gray-400">
                                        {shortSha}
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            </div>
        </div>
    );
}

function formatCommitDate(value: string | Date | undefined): string {
    if (!value) return '';
    return formatTimestamp(value instanceof Date ? value.toISOString() : value);
}
