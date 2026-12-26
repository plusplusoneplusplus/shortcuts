/**
 * ProviderBadge — pill-style indicator showing the AI provider for a chat.
 */

import { cn } from '../../ui/cn';
import { resolveActiveChatProvider } from '../../utils/providerSelection';
import { tr } from '../../../i18n';

export type ChatProvider = 'copilot' | 'codex' | 'claude' | 'freehand';
export type ProviderBadgeProvider = ChatProvider | 'auto-pending';

interface ProviderColorVariant {
    /** Pill border + bg + text classes (matches ChatStatusPill `variant.pill`). */
    pill: string;
    /** Leading dot color classes. */
    dot: string;
}

const PROVIDER_VARIANTS: Record<ChatProvider, ProviderColorVariant> = {
    copilot: {
        pill: 'border-success/40 bg-success/10 text-success dark:text-[#89d185]',
        dot: 'bg-success dark:bg-[#89d185]',
    },
    claude: {
        pill: 'border-[#d97757]/45 bg-[#d97757]/12 text-[#b5532c] dark:text-[#f4a17d]',
        dot: 'bg-[#d97757] dark:bg-[#f4a17d]',
    },
    codex: {
        pill: 'border-[#6366f1]/45 bg-[#6366f1]/12 text-[#4f46e5] dark:text-[#a5b4fc]',
        dot: 'bg-[#6366f1] dark:bg-[#a5b4fc]',
    },
    freehand: {
        pill: 'border-[#ff8a2a]/45 bg-[#ff8a2a]/12 text-[#c2580c] dark:text-[#fdba74]',
        dot: 'bg-[#ff8a2a] dark:bg-[#fdba74]',
    },
};

const AUTO_PENDING_VARIANT: ProviderColorVariant = {
    pill: 'border-[#848484]/40 bg-[#848484]/10 text-[#666666] dark:text-[#c5c5c5]',
    dot: 'bg-[#848484] dark:bg-[#c5c5c5]',
};

export function getTaskChatProvider(task: any): ChatProvider | undefined {
    const provider = task?.provider
        ?? task?.metadata?.provider
        ?? task?.metadata?.autoProviderRouting?.provider
        ?? task?.payload?.provider;
    return resolveActiveChatProvider(task, provider);
}

export function isTaskAutoProviderPending(task: any): boolean {
    if (getTaskChatProvider(task)) return false;
    if (task?.status !== 'queued') return false;
    const routing = task?.payload?.context?.autoProviderRouting ?? task?.metadata?.autoProviderRouting;
    return Boolean(
        routing
        && typeof routing === 'object'
        && !Array.isArray(routing)
        && routing.requested === true
    );
}

export function getTaskProviderBadgeProvider(task: any): ProviderBadgeProvider | undefined {
    return getTaskChatProvider(task) ?? (isTaskAutoProviderPending(task) ? 'auto-pending' : undefined);
}

export function getProviderLabel(provider: ChatProvider | undefined): string {
    return provider === 'codex'
        ? 'Codex'
        : provider === 'claude'
            ? 'Claude'
            : provider === 'freehand'
                ? 'Freehand'
                : 'Copilot';
}

export function getProviderDotClasses(provider: ChatProvider | undefined): string {
    if (provider && PROVIDER_VARIANTS[provider]) {
        return PROVIDER_VARIANTS[provider].dot;
    }
    return PROVIDER_VARIANTS.copilot.dot;
}

export interface ProviderBadgeProps {
    provider: ProviderBadgeProvider;
    className?: string;
}

export function ProviderBadge({ provider, className }: ProviderBadgeProps) {
    const label = provider === 'auto-pending'
        ? tr('chat.autoPending')
        : getProviderLabel(provider);
    const variant = provider === 'auto-pending'
        ? AUTO_PENDING_VARIANT
        : PROVIDER_VARIANTS[provider] ?? PROVIDER_VARIANTS.copilot;

    return (
        <span
            className={cn(
                'provider-badge inline-flex items-center gap-1.5 border rounded-full whitespace-nowrap',
                'text-[11px] leading-none font-medium h-[20px] px-2 flex-shrink-0',
                variant.pill,
                className,
            )}
            data-testid="provider-badge"
            data-provider={provider}
            title={tr('chat.agentLabel', { label })}
        >
            <span
                className={cn('inline-block w-[6px] h-[6px] rounded-full flex-shrink-0', variant.dot)}
                aria-hidden="true"
            />
            <span>{label}</span>
        </span>
    );
}
