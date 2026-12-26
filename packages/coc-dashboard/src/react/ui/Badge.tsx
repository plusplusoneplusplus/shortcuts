import type { ReactNode } from 'react';
import { cn } from './cn';

export interface BadgeProps {
    status: string;
    children?: ReactNode;
    className?: string;
    id?: string;
    title?: string;
}

const statusMap: Record<string, string> = {
    running: 'bg-accent/15 text-accent dark:text-accent-dark animate-pulse',
    queued: 'bg-[#848484]/15 text-ink-faint',
    completed: 'bg-success/15 text-success dark:text-[#89d185]',
    failed: 'bg-danger-bright/15 text-danger-bright dark:text-danger-dark',
    cancelled: 'bg-[#e8912d]/15 text-[#e8912d] dark:text-[#cca700]',
    warning: 'bg-[#f59e0b]/15 text-[#f59e0b] dark:text-[#fbbf24]',
};

export function Badge({ status, children, className, id, title }: BadgeProps) {
    return (
        <span id={id} title={title}
            className={cn(
                'inline-flex items-center gap-1 text-[11px] font-medium px-1.5 py-0.5 rounded',
                statusMap[status] ?? 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300',
                className
            )}
        >
            {children ?? status}
        </span>
    );
}
