/**
 * PromptsPanel — admin global system prompt editor + viewer for built-in
 * AI prompt templates. The editable "Global System Prompt" control sits at
 * the top; the built-in templates (Ralph prompts support admin overrides via
 * Edit/Save/Reset) render below. Fetches templates from GET /api/admin/prompts.
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { Spinner } from '../ui';
import { getSpaCocClientErrorMessage } from '../api/cocClient';
import { PromptCard } from './PromptCard';
import { GlobalSystemPromptEditor } from './GlobalSystemPromptEditor';
import { useAdminServer } from './adminTarget';

interface BuiltInPrompt {
    id: string;
    title: string;
    group: string;
    source: string;
    description: string;
    text: string;
    editable?: boolean;
    templateVars?: string[];
    hasOverride?: boolean;
    overrideText?: string;
}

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
    const [prompts, setPrompts] = useState<BuiltInPrompt[]>([]);
    const [loading, setLoading] = useState(true);

    const load = useCallback(async () => {
        setLoading(true);
        try {
            const data = await adminServer.client.admin.getPrompts();
            setPrompts(Object.values(data));
        } catch (err: unknown) {
            onErrorRef.current(getSpaCocClientErrorMessage(err, 'Failed to load prompts'));
        } finally {
            setLoading(false);
        }
    }, [adminServer]);

    useEffect(() => {
        load();
    }, [load]);

    const handleSave = useCallback(async (id: string, text: string) => {
        await adminServer.client.admin.updatePrompt(id, { text });
        setPrompts(prev => prev.map(p =>
            p.id === id ? { ...p, overrideText: text, hasOverride: true } : p
        ));
    }, [adminServer]);

    const handleReset = useCallback(async (id: string) => {
        await adminServer.client.admin.resetPromptOverride(id);
        setPrompts(prev => prev.map(p =>
            p.id === id ? { ...p, overrideText: undefined, hasOverride: false } : p
        ));
    }, [adminServer]);

    const grouped = new Map<string, BuiltInPrompt[]>();
    for (const p of prompts) {
        const list = grouped.get(p.group) ?? [];
        list.push(p);
        grouped.set(p.group, list);
    }

    const sortedGroups = [...grouped.entries()].sort(
        (a, b) => GROUP_ORDER.indexOf(a[0]) - GROUP_ORDER.indexOf(b[0])
    );

    return (
        <div className="space-y-4" data-testid="prompts-panel">
            <GlobalSystemPromptEditor onError={onError} />

            <div>
                <h2 className="text-sm font-semibold text-[#1e1e1e] dark:text-[#cccccc] mb-1">Prompt Templates</h2>
                <p className="text-xs text-[#616161] dark:text-[#9d9d9d]">
                    Built-in AI instructions used by CoC. Editable prompts can be customised via overrides; others are read-only.
                </p>
            </div>

            {loading ? (
                <div className="flex items-center gap-2 text-sm text-[#848484]" data-testid="prompts-loading">
                    <Spinner size="sm" /> Loading…
                </div>
            ) : (
                sortedGroups.map(([group, items]) => (
                    <div key={group} className="space-y-2">
                        <h3 className="text-xs font-semibold text-[#616161] dark:text-[#999] uppercase tracking-wide">
                            {group}
                        </h3>
                        {items.map(p => (
                            <PromptCard
                                key={p.id}
                                id={p.id}
                                title={p.title}
                                source={p.source}
                                description={p.description}
                                text={p.text}
                                editable={p.editable}
                                templateVars={p.templateVars}
                                hasOverride={p.hasOverride}
                                overrideText={p.overrideText}
                                onSave={p.editable ? handleSave : undefined}
                                onReset={p.editable ? handleReset : undefined}
                            />
                        ))}
                    </div>
                ))
            )}
        </div>
    );
}
