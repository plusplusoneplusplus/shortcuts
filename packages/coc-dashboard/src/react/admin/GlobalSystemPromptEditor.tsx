/**
 * GlobalSystemPromptEditor — admin editor for `chat.globalSystemPrompt`.
 *
 * The prompt is injected into every user-facing agent session across Copilot, Codex, and Claude through the shared
 * systemMessage path; it supplements — but does not override — CoC runtime constraints.
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { Spinner } from '../ui';
import { getSpaCocClientErrorMessage } from '../api/cocClient';
import { SettingsCard } from './SettingsCard';
import { useAdminSaveShortcut } from './useAdminSaveShortcut';
import { useAdminDirtyGuard, useAdminServer } from './adminTarget';
import { getServerConfig, updateServerConfig } from '../api/settings';
import { tr } from '../../i18n';

interface GlobalSystemPromptEditorProps {
    onError: (msg: string) => void;
}

export function GlobalSystemPromptEditor({ onError }: GlobalSystemPromptEditorProps) {
    const adminServer = useAdminServer();
    // Parents pass an inline onError; keep it out of `load`'s deps, or every
    // parent render refetches (and a render that the fetch causes loops forever).
    const onErrorRef = useRef(onError);
    onErrorRef.current = onError;
    const [value, setValue] = useState('');
    const [saved, setSaved] = useState('');
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const inFlight = useRef(false);
    const savedRef = useRef('');

    const load = useCallback(async () => {
        setLoading(true);
        try {
            const data = await getServerConfig(adminServer.client);
            const current = data.resolved?.chat?.globalSystemPrompt ?? '';
            setValue(current);
            setSaved(current);
            savedRef.current = current;
        } catch (err: unknown) {
            onErrorRef.current(getSpaCocClientErrorMessage(err, tr('admin.failedToLoadGlobalSystemPrompt')));
        } finally {
            setLoading(false);
        }
    }, [adminServer]);

    useEffect(() => {
        void load();
    }, [load]);

    const dirty = value !== saved;

    const handleSave = useCallback(async () => {
        if (inFlight.current || value === savedRef.current) return;
        inFlight.current = true;
        setSaving(true);
        setError(null);
        try {
            // Empty/whitespace-only input clears the stored value.
            const next = value.trim() ? value : null;
            await updateServerConfig({ 'chat.globalSystemPrompt': next }, adminServer.client);
            const applied = next ?? '';
            setValue(applied);
            setSaved(applied);
            savedRef.current = applied;
        } catch (err: unknown) {
            setError(getSpaCocClientErrorMessage(err, tr('admin.failedToSaveGlobalSystemPrompt')));
        } finally {
            inFlight.current = false;
            setSaving(false);
        }
    }, [adminServer, value]);

    const handleCancel = useCallback(() => {
        setValue(saved);
        setError(null);
    }, [saved]);

    const handleClear = useCallback(async () => {
        if (inFlight.current) return;
        inFlight.current = true;
        setSaving(true);
        setError(null);
        try {
            await updateServerConfig({ 'chat.globalSystemPrompt': null }, adminServer.client);
            setValue('');
            setSaved('');
            savedRef.current = '';
        } catch (err: unknown) {
            setError(getSpaCocClientErrorMessage(err, tr('admin.failedToClearGlobalSystemPrompt')));
        } finally {
            inFlight.current = false;
            setSaving(false);
        }
    }, [adminServer]);

    useAdminSaveShortcut(true, [{ dirty, saving: loading || saving, onSave: handleSave }]);
    useAdminDirtyGuard('global-system-prompt', { label: tr('admin.globalSystemPrompt'), dirty, saving, save: handleSave });

    if (loading) {
        return (
            <section className="ar-card" data-testid="global-system-prompt-loading">
                <div className="ar-card-body flex items-center gap-2 text-sm text-ink-faint">
                    <Spinner size="sm" />{' '}{tr('admin.loadingGlobalPrompt')}
                </div>
            </section>
        );
    }

    return (
        <SettingsCard
            title={tr('admin.globalSystemPrompt2')}
            description={tr('admin.injectedIntoEveryUserFacingAgent')}
            badge={tr('admin.badgeGlobal')}
            dirty={dirty}
            saving={saving}
            onSave={handleSave}
            onCancel={handleCancel}
            data-testid="global-system-prompt"
        >
            <textarea
                className="ar-textarea w-full"
                rows={8}
                value={value}
                onChange={e => setValue(e.target.value)}
                placeholder={tr('admin.eGAlwaysCiteFilePaths')}
                disabled={saving}
                aria-label={tr('admin.globalSystemPrompt2')}
                data-testid="global-system-prompt-input"
                style={{ fontFamily: 'monospace', fontSize: '12px', resize: 'vertical' }}
            />
            {error && (
                <div className="text-xs text-red-500 mt-2" data-testid="global-system-prompt-error">{error}</div>
            )}
            <div className="flex mt-2">
                <button
                    type="button"
                    className="ar-btn ar-btn-ghost ar-btn-sm"
                    onClick={handleClear}
                    disabled={saving || (!saved && !value)}
                    data-testid="global-system-prompt-clear"
                    title={tr('admin.clearTheStoredGlobalSystemPrompt')}
                >
                    {tr('common.clear')}
                </button>
            </div>
        </SettingsCard>
    );
}
