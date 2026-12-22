/** How full a chat's context window is: live values from the event stream, seeded from the saved chat. */

import { useCallback, useEffect, useState } from 'react';
import type { ModelInfo } from '../../../hooks/useModels';

export function useSessionTokens(sessionModel: string | undefined, activeProviderModels: ModelInfo[]) {
    const [sessionTokenLimit, setSessionTokenLimit] = useState<number | undefined>(undefined);
    const [sessionCurrentTokens, setSessionCurrentTokens] = useState<number | undefined>(undefined);
    const [sessionSystemTokens, setSessionSystemTokens] = useState<number | undefined>(undefined);
    const [sessionToolTokens, setSessionToolTokens] = useState<number | undefined>(undefined);
    const [sessionConversationTokens, setSessionConversationTokens] = useState<number | undefined>(undefined);

    // The model catalog gives the limit until the chat or its event stream reports one.
    useEffect(() => {
        if (!sessionModel || sessionTokenLimit !== undefined) return;
        const info = activeProviderModels.find(m => m.id === sessionModel);
        if (info?.tokenLimit && info.tokenLimit > 0) {
            setSessionTokenLimit(info.tokenLimit);
        }
    }, [activeProviderModels, sessionModel, sessionTokenLimit]);

    // Chats that aren't running never open the event stream, so the saved chat is their only
    // source. A field it lacks never clears a live value.
    const seedSessionTokensFromProcess = useCallback((loadedProcess: any) => {
        if (!loadedProcess) return;
        if (typeof loadedProcess.tokenLimit === 'number') setSessionTokenLimit(loadedProcess.tokenLimit);
        if (typeof loadedProcess.currentTokens === 'number') setSessionCurrentTokens(loadedProcess.currentTokens);
        if (typeof loadedProcess.systemTokens === 'number') setSessionSystemTokens(loadedProcess.systemTokens);
        if (typeof loadedProcess.toolDefinitionsTokens === 'number') setSessionToolTokens(loadedProcess.toolDefinitionsTokens);
        if (typeof loadedProcess.conversationTokens === 'number') setSessionConversationTokens(loadedProcess.conversationTokens);
    }, []);

    const resetSessionTokens = useCallback(() => {
        setSessionTokenLimit(undefined);
        setSessionCurrentTokens(undefined);
        setSessionSystemTokens(undefined);
        setSessionToolTokens(undefined);
        setSessionConversationTokens(undefined);
    }, []);

    return {
        values: { sessionTokenLimit, sessionCurrentTokens, sessionSystemTokens, sessionToolTokens, sessionConversationTokens },
        setters: { setSessionTokenLimit, setSessionCurrentTokens, setSessionSystemTokens, setSessionToolTokens, setSessionConversationTokens },
        seedSessionTokensFromProcess,
        resetSessionTokens,
    };
}
