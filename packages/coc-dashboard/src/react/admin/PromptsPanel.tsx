/**
 * PromptsPanel — admin global system prompt editor + viewer for built-in AI prompt templates. The editable "Global
 * System Prompt" control sits at the top; the built-in templates render below, read-only, from ExtensionService
 * (ListExtensions, kind PROMPT) on the Admin server.
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { Spinner } from '../ui';
import { getSpaCocClientErrorMessage } from '../api/cocClient';
import { PromptCard } from './PromptCard';
import { GlobalSystemPromptEditor } from './GlobalSystemPromptEditor';
import { useAdminServer } from './adminTarget';
import { ExtensionKind, ExtensionService, type Extension } from '@plusplusoneplusplus/coc-api';
import { createRpcClient, rpcTargetOf } from '../api/rpc';
import { tr } from '../../i18n';

interface PromptsPanelProps {
    onError: (msg: string) => void;
}

const GROUP_ORDER = ['Pipeline', 'Memory', 'UI'];

export function PromptsPanel({ onError }: PromptsPanelProps) {
    const adminServer = useAdminServer();
    // Parents pass an inline onError; keep it out of `load`'s deps, or every
    // parent render refetches (and a render that the fetch causes loops forever).
    const onErrorRef = useRef(onError);
    onErrorRef.current = onError;
    const [prompts, setPrompts] = useState<Extension[]>([]);
    const [loading, setLoading] = useState(true);

    const load = useCallback(async () => {
        setLoading(true);
        try {
            const rpc = createRpcClient(ExtensionService, rpcTargetOf(adminServer.client));
            setPrompts((await rpc.listExtensions({ kinds: [ExtensionKind.PROMPT] })).extensions);
        } catch (err: unknown) {
            onErrorRef.current(getSpaCocClientErrorMessage(err, tr('admin.failedToLoadPrompts')));
        } finally {
            setLoading(false);
        }
    }, [adminServer]);

    useEffect(() => {
        load();
    }, [load]);


    const grouped = new Map<string, Extension[]>();
    for (const p of prompts) {
        const group = p.prompt?.group ?? '';
        const list = grouped.get(group) ?? [];
        list.push(p);
        grouped.set(group, list);
    }

    const sortedGroups = [...grouped.entries()].sort(
        (a, b) => GROUP_ORDER.indexOf(a[0]) - GROUP_ORDER.indexOf(b[0])
    );

    return (
        <div className="space-y-4" data-testid="prompts-panel">
            <GlobalSystemPromptEditor onError={onError} />

            <div>
                <h2 className="text-sm font-semibold text-ink dark:text-ink-dark mb-1">{tr('admin.promptTemplates')}</h2>
                <p className="text-xs text-ink-soft dark:text-ink-dark-muted">
                    {tr('admin.builtInAiInstructionsUsedBy')}
                </p>
            </div>

            {loading ? (
                <div className="flex items-center gap-2 text-sm text-ink-faint" data-testid="prompts-loading">
                    <Spinner size="sm" />{' '}{tr('common.loading')}
                </div>
            ) : (
                sortedGroups.map(([group, items]) => (
                    <div key={group} className="space-y-2">
                        <h3 className="text-xs font-semibold text-ink-soft dark:text-ink-dark-faint uppercase tracking-wide">
                            {group}
                        </h3>
                        {items.map(p => (
                            <PromptCard
                                key={p.id}
                                title={p.name}
                                source={p.prompt?.source ?? ''}
                                description={p.description}
                                text={p.prompt?.text ?? ''}
                            />
                        ))}
                    </div>
                ))
            )}
        </div>
    );
}
