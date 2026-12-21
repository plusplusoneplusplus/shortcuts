/**
 * What a follow-up in an existing chat is sent with: provider, model, effort (or effort tier) and
 * style. Seeds each from the conversation's record, and keeps the picks per conversation.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { isChatStyle, type ChatStyle } from '@plusplusoneplusplus/coc-shared/coc';
import type { CocClient } from '../../../api/coc-client';
import { chatRpc } from '../../../api/chatRpc';
import { useChatProviderSwitchingEnabled } from '../../../hooks/feature-flags/useChatProviderSwitchingEnabled';
import { useChatStyleSelectorEnabled } from '../../../hooks/feature-flags/useChatStyleSelectorEnabled';
import { useAgentProviders } from '../../../hooks/useAgentProviders';
import { useModels, type ModelInfo } from '../../../hooks/useModels';
import { useProviderEffortTiers, type EffortTierKey } from '../../../hooks/useProviderEffortTiers';
import { useProviderReasoningEfforts } from '../../../hooks/useProviderReasoningEfforts';
import { getDefaultChatStyle, isEffortLevelsEnabled } from '../../../utils/config';
import { deriveEffort } from '../../../utils/effortUtils';
import { isConcreteChatProvider, type AgentSelectorProvider, type ConcreteChatProvider } from '../../../utils/providerSelection';
import { resolveEffectiveTier, resolveEffortTier } from '../../../utils/resolveEffortTier';
import { buildEffortOptionsForModel, type EffortLevel } from '../EffortPillSelector';
import type { CustomModelEffort } from '../EffortTierSelector';
import type { ChatProvider } from '../ProviderBadge';
import { selectPickableModels, useModelCommand } from './useModelCommand';

export interface FollowUpComposerSettingsOptions {
    client: CocClient;
    taskId: string;
    processId: string | null | undefined;
    workspaceId?: string;
    /** The server that owns the chat; undefined for this page's own. */
    owningServerBaseUrl?: string;
    /** The server whose Style setting applies. */
    styleServerBaseUrl?: string;
    /** False until the messages are in: the provider lists wait for them. */
    providerDetailsReady: boolean;
    conversationProvider: ChatProvider;
    sessionModel?: string;
    processDetails: any;
    setProcessDetails: Dispatch<SetStateAction<any>>;
}

export function useFollowUpComposerSettings({
    client, taskId, processId, workspaceId, owningServerBaseUrl, styleServerBaseUrl, providerDetailsReady,
    conversationProvider, sessionModel, processDetails, setProcessDetails,
}: FollowUpComposerSettingsOptions) {
    const [effortOverride, setEffortOverride] = useState<EffortLevel | null>(null);
    const [selectedFollowUpEffortTier, setSelectedFollowUpEffortTier] = useState<EffortTierKey>('medium');
    // Exact model + effort picked instead of a tier, kept per conversation in
    // `metadata.afterCustomModelEffort`; a tier pick or provider switch clears it.
    const [followUpCustomModelEffort, setFollowUpCustomModelEffort] = useState<CustomModelEffort | null>(null);
    const [pendingProvider, setPendingProvider] = useState<ConcreteChatProvider | null>(null);
    // Style belongs to THIS conversation, not to the workspace. `null` means the
    // user has not touched the selector here, so the value follows whatever the
    // process record last recorded (`metadata.chatStyle`, written on every turn);
    // a pick sets the override and wins from then on, including over a
    // later-arriving record. Reset per process.
    const [chatStyleOverride, setChatStyleOverride] = useState<ChatStyle | null>(null);
    const recordedChatStyle = isChatStyle((processDetails as any)?.metadata?.chatStyle)
        ? ((processDetails as any).metadata.chatStyle as ChatStyle)
        : undefined;
    const followUpChatStyle = chatStyleOverride ?? recordedChatStyle ?? getDefaultChatStyle();
    /** Set to true the first time we initialise effortOverride from processDetails.config.
     *  Reset to false on taskId change so every new conversation gets a fresh init. */
    const effortInitializedRef = useRef(false);
    /** Set to true the first time we initialise the follow-up effort tier from the
     *  conversation's `metadata.afterEffortTier` (per-conversation read-back, AC-02),
     *  or when the user explicitly picks a tier. Prevents the init fallback from
     *  clobbering a seeded value or an in-flight pick. Reset on taskId change. */
    const afterTierInitializedRef = useRef(false);
    /** Tracks first mount of the model-override effect so we don't re-derive on initial render. */
    const modelOverrideMountedRef = useRef(false);
    const providerComposerSettingsRef = useRef<Partial<Record<ConcreteChatProvider, {
        model: string | null;
        effort: EffortLevel | null;
        tier: EffortTierKey;
    }>>>({});

    const composerProvider: ConcreteChatProvider = pendingProvider ?? conversationProvider;
    const { models: activeProviderModels } = useModels(conversationProvider, owningServerBaseUrl, providerDetailsReady);
    const { models: availableModels } = useModels(composerProvider, owningServerBaseUrl, providerDetailsReady);
    // Per-provider, per-model reasoning-effort preferences for mid-conversation model-swap re-derive.
    const reasoningEfforts = useProviderReasoningEfforts(composerProvider, owningServerBaseUrl, providerDetailsReady);
    const { tiers: followUpEffortTierMap, loading: followUpEffortTiersLoading } = useProviderEffortTiers(composerProvider, owningServerBaseUrl, undefined, providerDetailsReady);
    const followUpHasTiers = !followUpEffortTiersLoading && (['low', 'medium', 'high'] as EffortTierKey[]).some(k => !!followUpEffortTierMap[k]?.model);
    const useFollowUpEffortTierMode = isEffortLevelsEnabled() && followUpHasTiers;
    const pickableModels = selectPickableModels(availableModels);
    const modelCommand = useModelCommand(pickableModels);
    const { providers: rawFollowUpProviders, loading: followUpProvidersLoading } = useAgentProviders(owningServerBaseUrl, providerDetailsReady);
    const followUpProviderOptions = useMemo<AgentSelectorProvider[]>(() => rawFollowUpProviders
        .filter(provider => isConcreteChatProvider(provider.id))
        .map(provider => provider.id === conversationProvider
            ? { ...provider, id: provider.id as ConcreteChatProvider, enabled: true, available: true, reason: undefined }
            : { ...provider, id: provider.id as ConcreteChatProvider }), [rawFollowUpProviders, conversationProvider]);

    const handleFollowUpProviderChange = useCallback((provider: ConcreteChatProvider) => {
        providerComposerSettingsRef.current[composerProvider] = {
            model: modelCommand.modelOverride,
            effort: effortOverride,
            tier: selectedFollowUpEffortTier,
        };
        const restored = providerComposerSettingsRef.current[provider];
        setPendingProvider(provider === conversationProvider ? null : provider);
        setFollowUpCustomModelEffort(null);
        modelCommand.setModelOverride(restored?.model ?? null);
        setEffortOverride(restored?.effort ?? null);
        if (restored?.tier) setSelectedFollowUpEffortTier(restored.tier);
    }, [composerProvider, conversationProvider, effortOverride, modelCommand.modelOverride, modelCommand.setModelOverride, selectedFollowUpEffortTier]);

    // Resolve the Style flag from the server that owns this process, so a remote
    // conversation follows its own server's setting, not the local one's.
    const chatStyleSelectorEnabled = useChatStyleSelectorEnabled(styleServerBaseUrl);
    const chatProviderSwitchingEnabled = useChatProviderSwitchingEnabled(owningServerBaseUrl);
    useEffect(() => {
        if (!chatProviderSwitchingEnabled) setPendingProvider(null);
    }, [chatProviderSwitchingEnabled]);

    useEffect(() => {
        setPendingProvider(null);
        providerComposerSettingsRef.current = {};
    }, [taskId]);
    useEffect(() => {
        if (pendingProvider === conversationProvider) setPendingProvider(null);
    }, [conversationProvider, pendingProvider]);
    useEffect(() => {
        effortInitializedRef.current = false;
        afterTierInitializedRef.current = false;
        setFollowUpCustomModelEffort(null);
        setChatStyleOverride(null);
        modelOverrideMountedRef.current = false;
        setEffortOverride(null);
    }, [taskId]);

    // Derive effort picker options from the effective model (override or session model).
    // `chatEffectiveModelInfo` drives both option-set and disabled state so that
    // switching model mid-conversation updates the pill immediately.
    const composerSessionModel = pendingProvider ? undefined : sessionModel;
    const chatEffectiveModelId = modelCommand.modelOverride ?? composerSessionModel;
    const chatEffectiveModelInfo = availableModels.find((m: ModelInfo) => m.id === chatEffectiveModelId);
    const sessionModelInfo = activeProviderModels.find((m: ModelInfo) => m.id === sessionModel);
    const effortOptions = buildEffortOptionsForModel(chatEffectiveModelInfo?.supportedReasoningEfforts);
    // Disable the effort picker when the model's capabilities explicitly report no reasoning support.
    const effortPickerDisabled = Boolean(chatEffectiveModelInfo && chatEffectiveModelInfo.capabilities?.supports.reasoningEffort === false);

    // ── Effort initialisation from the conversation's recorded effort (§5.1) ──
    // Fires once per task load when processDetails becomes available. The
    // process record keeps the latest turn's effort in `metadata.reasoningEffort`
    // (follow-ups update it like `metadata.model`), so reopening a chat restores
    // the effort the last turn ran with instead of resetting it.
    // `sessionModelInfo` is included so that if models load after processDetails,
    // the validation against supportedReasoningEfforts still runs.
    useEffect(() => {
        if (!processDetails || effortInitializedRef.current) return;
        effortInitializedRef.current = true;
        const configEffort = ((processDetails as any)?.metadata?.reasoningEffort
            ?? (processDetails as any)?.config?.reasoningEffort) as string | undefined;
        const supported = sessionModelInfo?.supportedReasoningEfforts;
        const capSupports = !sessionModelInfo || sessionModelInfo.capabilities?.supports.reasoningEffort !== false;
        const derived = deriveEffort(configEffort, supported, capSupports);
        setEffortOverride(derived);
        if (derived !== null) {
            console.debug('[coc-effort-auto-derive]', {
                trigger: 'existing-chat-init',
                modelId: sessionModel,
                derivedEffort: derived,
            });
        }
    }, [processDetails, sessionModelInfo]); // eslint-disable-line react-hooks/exhaustive-deps

    // ── Mid-conversation model-override swap re-derive (§5.4) ──
    // Fires when the user picks a different model override.
    // Skipped on initial mount so it doesn't clobber the init effect above.
    useEffect(() => {
        if (!modelOverrideMountedRef.current) {
            modelOverrideMountedRef.current = true;
            return;
        }
        const preferred = reasoningEfforts[chatEffectiveModelId ?? ''];
        const supported = chatEffectiveModelInfo?.supportedReasoningEfforts;
        const capSupports = !chatEffectiveModelInfo || chatEffectiveModelInfo.capabilities?.supports.reasoningEffort !== false;
        const derived = deriveEffort(preferred, supported, capSupports);
        setEffortOverride(derived);
        if (derived !== null) {
            console.debug('[coc-effort-auto-derive]', {
                trigger: 'model-swap',
                modelId: chatEffectiveModelId,
                derivedEffort: derived,
            });
        }
    }, [modelCommand.modelOverride]); // eslint-disable-line react-hooks/exhaustive-deps

    // ── Validation guard: clear effort when model loads and stored effort is unsupported (§5.1 edge) ──
    // Handles the case where processDetails loaded before models, so the init ran
    // with an unknown model. Once models load, re-validate.
    useEffect(() => {
        if (!effortOverride || !chatEffectiveModelInfo) return;
        const supported = chatEffectiveModelInfo.supportedReasoningEfforts;
        if (supported && supported.length > 0 && !supported.includes(effortOverride)) {
            setEffortOverride(null);
        }
    }, [chatEffectiveModelInfo, effortOverride]);

    /** Records that the user has explicitly picked — prevents mid-conversation
     *  re-derives from accidentally overwriting an in-flight pick. */
    const handleEffortChange = useCallback((effort: EffortLevel | null) => {
        setEffortOverride(effort);
    }, []);

    // Restore the follow-up effort tier per conversation (AC-02). Prefer the
    // per-conversation seed persisted on the process record
    // (`metadata.afterEffortTier`); fall back to the workspace-global last choice,
    // then `medium`. Runs once per chat and is finalised only once the process
    // record loads, so a later PATCH (AC-03) or an in-flight pick is not reverted.
    useEffect(() => {
        if (afterTierInitializedRef.current) return;
        const seededCustom = (processDetails as any)?.metadata?.afterCustomModelEffort;
        if (seededCustom && typeof seededCustom.model === 'string' && seededCustom.model) {
            setFollowUpCustomModelEffort({
                model: seededCustom.model,
                reasoningEffort: typeof seededCustom.reasoningEffort === 'string' ? seededCustom.reasoningEffort : null,
            });
        }
        const seeded = (processDetails as any)?.metadata?.afterEffortTier;
        if (seeded === 'very-low' || seeded === 'low' || seeded === 'medium' || seeded === 'high') {
            afterTierInitializedRef.current = true;
            setSelectedFollowUpEffortTier(seeded);
            return;
        }
        const stored = localStorage.getItem(`coc:effort-tier:${workspaceId ?? 'default'}`);
        setSelectedFollowUpEffortTier(stored === 'low' || stored === 'medium' || stored === 'high' ? stored : 'medium');
        // Only lock in the fallback once the process record has actually loaded;
        // until then a later-arriving seeded value can still take precedence.
        if (processDetails) afterTierInitializedRef.current = true;
    }, [processDetails, workspaceId]); // eslint-disable-line react-hooks/exhaustive-deps

    function handleFollowUpChatStyleChange(style: ChatStyle) {
        setChatStyleOverride(style);
    }

    // When the selected tier becomes unconfigured, fall back to the first configured tier.
    useEffect(() => {
        if (!useFollowUpEffortTierMode) return;
        const effective = resolveEffectiveTier(selectedFollowUpEffortTier, followUpEffortTierMap);
        if (effective !== selectedFollowUpEffortTier) {
            setSelectedFollowUpEffortTier(effective);
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [useFollowUpEffortTierMode, followUpEffortTierMap]);

    // Persist the follow-up effort tier per conversation (AC-03). Apply the change
    // optimistically, then PATCH `metadata.afterEffortTier` in the background
    // (best-effort — keep the UI value and log on failure). This no longer writes
    // the workspace-global `coc:effort-tier` key, so one chat's tier can't leak
    // into another. `afterTierInitializedRef` marks the pick so the read-back
    // init can't overwrite it if the process record loads afterwards.
    function handleFollowUpEffortTierChange(tier: EffortTierKey) {
        afterTierInitializedRef.current = true;
        const hadCustom = followUpCustomModelEffort !== null;
        setFollowUpCustomModelEffort(null);
        setSelectedFollowUpEffortTier(tier);
        if (!processId) return;
        chatRpc(client).updateChat({ chat: { id: processId, metadata: { afterEffortTier: tier, ...(hadCustom ? { afterCustomModelEffort: null } : {}) } }, updateMask: { paths: ['metadata'] } })
            .then(({ chat }) => {
                if (chat) {
                    setProcessDetails((prev: any) => (prev ? { ...prev, metadata: chat.metadata } : prev));
                }
            })
            .catch((err: unknown) => {
                console.warn('[coc-after-effort-tier] failed to persist tier', err);
            });
    }

    function handleFollowUpCustomModelEffortChange(custom: CustomModelEffort | null) {
        afterTierInitializedRef.current = true;
        setFollowUpCustomModelEffort(custom);
        if (!processId) return;
        chatRpc(client).updateChat({ chat: { id: processId, metadata: { afterCustomModelEffort: custom ? { ...custom } : null } }, updateMask: { paths: ['metadata'] } })
            .then(({ chat }) => {
                if (chat) {
                    setProcessDetails((prev: any) => (prev ? { ...prev, metadata: chat.metadata } : prev));
                }
            })
            .catch((err: unknown) => {
                console.warn('[coc-after-custom-model-effort] failed to persist custom model', err);
            });
    }

    // Resolve effective model + effort for follow-up sends: tier mode takes priority over legacy controls.
    const activeFollowUpCustom = useFollowUpEffortTierMode ? followUpCustomModelEffort : null;
    const followUpTierPayload = activeFollowUpCustom
        ? { model: activeFollowUpCustom.model, reasoningEffort: activeFollowUpCustom.reasoningEffort }
        : useFollowUpEffortTierMode
            ? resolveEffortTier(selectedFollowUpEffortTier, followUpEffortTierMap)
            : null;
    const effectiveFollowUpModelOverride = followUpTierPayload?.model ?? modelCommand.modelOverride ?? null;
    const effectiveFollowUpEffort = (followUpTierPayload !== null
        ? followUpTierPayload.reasoningEffort as EffortLevel | null
        : effortOverride);

    return {
        pendingProvider,
        setPendingProvider,
        chatProviderSwitchingEnabled,
        activeProviderModels,
        /** What a follow-up is sent with, after tiers and overrides. */
        modelOverride: effectiveFollowUpModelOverride,
        effort: effectiveFollowUpEffort,
        chatStyle: chatStyleSelectorEnabled ? followUpChatStyle : undefined,
        /** The settings' part of FollowUpInputArea's props. */
        composerProps: {
            modelCommand,
            sessionModel: composerSessionModel,
            activeProvider: conversationProvider,
            selectedProvider: composerProvider,
            providerOptions: followUpProviderOptions,
            providerOptionsLoading: followUpProvidersLoading,
            onProviderChange: handleFollowUpProviderChange,
            effortOverride,
            effortOptions,
            effortDisabled: effortPickerDisabled,
            onEffortChange: handleEffortChange,
            useEffortTierMode: useFollowUpEffortTierMode,
            effortTierMap: followUpEffortTierMap,
            selectedEffortTier: selectedFollowUpEffortTier,
            onEffortTierChange: handleFollowUpEffortTierChange,
            customModelEffort: activeFollowUpCustom,
            onCustomModelEffortChange: handleFollowUpCustomModelEffortChange,
            customModels: pickableModels,
            chatStyle: chatStyleSelectorEnabled ? followUpChatStyle : undefined,
            onChatStyleChange: chatStyleSelectorEnabled ? handleFollowUpChatStyleChange : undefined,
        },
    };
}
