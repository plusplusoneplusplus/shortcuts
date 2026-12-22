/**
 * useAdminConfigForm — controller for the "Task limits" (AI behavior) and "Suggestions & questions" (Chat) cards.
 *
 * Owns the parallel/timeout form, the chat behaviour toggles (follow-up suggestions, ask-user), per-card
 * dirty/saving state, validation, and the `admin.updateConfig` payloads. Both cards read the same resolved config
 * object, so they hydrate together.
 */
import { useCallback, useState } from 'react';
import { getSpaCocClientErrorMessage } from '../api/cocClient';
import { invalidateDisplaySettings } from '../hooks/preferences/useDisplaySettings';
import { useAdminServer } from './adminTarget';
import { updateServerConfig } from '../api/settings';
import { tr } from '../../i18n';

interface AiExecSnapshot {
    parallel: string;
    timeout: string;
    idleTimeout: string;
}

interface ChatSnapshot {
    followUpEnabled: boolean;
    followUpCount: string;
    askUserEnabled: boolean;
}

export interface UseAdminConfigFormOptions {
    addToast: (message: string, type: 'success' | 'error') => void;
}

export function useAdminConfigForm({ addToast }: UseAdminConfigFormOptions) {
    const adminServer = useAdminServer();
    // Task limits
    const [configForm, setConfigForm] = useState<Record<string, string>>({});
    const [aiExecSnapshot, setAiExecSnapshot] = useState<AiExecSnapshot>({ parallel: '1', timeout: '', idleTimeout: '' });
    const [aiExecSaving, setAiExecSaving] = useState(false);

    // Suggestions & questions
    const [chatFollowUpEnabled, setChatFollowUpEnabled] = useState(true);
    const [chatFollowUpCount, setChatFollowUpCount] = useState('3');
    const [chatAskUserEnabled, setChatAskUserEnabled] = useState(false);
    const [chatSnapshot, setChatSnapshot] = useState<ChatSnapshot>({ followUpEnabled: true, followUpCount: '3', askUserEnabled: false });
    const [chatSaving, setChatSaving] = useState(false);

    /** Loads both cards from a freshly-fetched resolved config. */
    const hydrate = useCallback((resolved: any) => {
        const form = {
            parallel: String(resolved.parallel ?? 1),
            timeout: resolved.timeout != null ? String(resolved.timeout) : '',
            idleTimeout: resolved.idleTimeout != null ? String(resolved.idleTimeout) : '',
        };
        setConfigForm(form);
        setAiExecSnapshot(form);

        const fue = resolved.chat?.followUpSuggestions?.enabled ?? true;
        const fuc = String(resolved.chat?.followUpSuggestions?.count ?? 3);
        const aue = resolved.chat?.askUser?.enabled ?? false;
        setChatFollowUpEnabled(fue);
        setChatFollowUpCount(fuc);
        setChatAskUserEnabled(aue);
        setChatSnapshot({ followUpEnabled: fue, followUpCount: fuc, askUserEnabled: aue });
    }, []);

    const aiExecDirty = configForm.parallel !== aiExecSnapshot.parallel ||
        configForm.timeout !== aiExecSnapshot.timeout ||
        configForm.idleTimeout !== aiExecSnapshot.idleTimeout;

    const chatDirty = chatFollowUpEnabled !== chatSnapshot.followUpEnabled ||
        chatFollowUpCount !== chatSnapshot.followUpCount ||
        chatAskUserEnabled !== chatSnapshot.askUserEnabled;

    const handleSaveAiExec = useCallback(async () => {
        const errors: string[] = [];
        const parallel = Number(configForm.parallel);
        if (isNaN(parallel) || parallel < 1) errors.push(tr('admin.parallelismMustBeAtLeast1'));
        const timeoutStr = configForm.timeout.trim();
        let timeoutValue: number | null = null;
        if (timeoutStr !== '') {
            const timeout = Number(timeoutStr);
            if (isNaN(timeout) || !Number.isInteger(timeout) || timeout < 1) {
                errors.push(tr('admin.timeoutMustBeAPositiveInteger'));
            } else {
                timeoutValue = timeout;
            }
        }
        const idleTimeoutStr = (configForm.idleTimeout ?? '').trim();
        let idleTimeoutValue: number | null = null;
        if (idleTimeoutStr !== '') {
            const idleTimeout = Number(idleTimeoutStr);
            if (isNaN(idleTimeout) || !Number.isInteger(idleTimeout) || idleTimeout < 1) {
                errors.push(tr('admin.idleTimeoutMustBeAPositive'));
            } else {
                idleTimeoutValue = idleTimeout;
            }
        }
        if (errors.length) { addToast(errors.join('; '), 'error'); return; }
        setAiExecSaving(true);
        try {
            const payload: Record<string, unknown> = { parallel, timeout: timeoutValue, idleTimeout: idleTimeoutValue };
            await updateServerConfig(payload, adminServer.client);
            addToast(tr('admin.settingsSaved'), 'success');
            setAiExecSnapshot({ parallel: configForm.parallel, timeout: configForm.timeout, idleTimeout: configForm.idleTimeout });
        } catch (err: unknown) {
            addToast(getSpaCocClientErrorMessage(err, tr('common.saveFailed')), 'error');
        } finally {
            setAiExecSaving(false);
        }
    }, [adminServer, configForm, addToast]);

    const handleCancelAiExec = useCallback(() => {
        setConfigForm({ ...aiExecSnapshot });
    }, [aiExecSnapshot]);

    const handleSaveChat = useCallback(async () => {
        const errors: string[] = [];
        const count = Number(chatFollowUpCount);
        if (isNaN(count) || !Number.isInteger(count) || count < 1 || count > 5) {
            errors.push(tr('admin.followUpCountMustBeAn'));
        }
        if (errors.length) { addToast(errors.join('; '), 'error'); return; }
        setChatSaving(true);
        try {
            const payload: Record<string, unknown> = {
                'chat.followUpSuggestions.enabled': chatFollowUpEnabled,
                'chat.followUpSuggestions.count': count,
                'chat.askUser.enabled': chatAskUserEnabled,
            };
            await updateServerConfig(payload, adminServer.client);
            addToast(tr('admin.settingsSaved'), 'success');
            if (!adminServer.isRemote) invalidateDisplaySettings();
            setChatSnapshot({ followUpEnabled: chatFollowUpEnabled, followUpCount: chatFollowUpCount, askUserEnabled: chatAskUserEnabled });
        } catch (err: unknown) {
            addToast(getSpaCocClientErrorMessage(err, tr('common.saveFailed')), 'error');
        } finally {
            setChatSaving(false);
        }
    }, [adminServer, chatFollowUpEnabled, chatFollowUpCount, chatAskUserEnabled, addToast]);

    const handleCancelChat = useCallback(() => {
        setChatFollowUpEnabled(chatSnapshot.followUpEnabled);
        setChatFollowUpCount(chatSnapshot.followUpCount);
        setChatAskUserEnabled(chatSnapshot.askUserEnabled);
    }, [chatSnapshot]);

    return {
        // Task limits
        configForm, setConfigForm,
        aiExecDirty, aiExecSaving,
        handleSaveAiExec, handleCancelAiExec,
        // Suggestions & questions
        chatFollowUpEnabled, setChatFollowUpEnabled,
        chatFollowUpCount, setChatFollowUpCount,
        chatAskUserEnabled, setChatAskUserEnabled,
        chatDirty, chatSaving,
        handleSaveChat, handleCancelChat,
        // Shared
        hydrate,
    };
}

export type AdminConfigForm = ReturnType<typeof useAdminConfigForm>;
