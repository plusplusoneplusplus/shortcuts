import { useCallback, useEffect, useMemo, useState } from 'react';
import { useBreakpoint } from '../../../hooks/ui/useBreakpoint';
import {
    clearReviewChatMinimized,
    isReviewChatPinned,
    getReviewChatTargetStorageId,
    readReviewChatMinimized,
    readReviewChatOpen,
    resolveReviewChatPresentation,
    pinReviewChat,
    unpinReviewChat,
    writeReviewChatMinimized,
    writeReviewChatOpen,
} from '../commits/commitChatPlacement';
import type { ReviewChatPresentation, ReviewChatTarget } from '../commits/commitChatPlacement';

export interface UseReviewChatPresentationOptions {
    target: ReviewChatTarget | undefined;
    supportsChat?: boolean;
    /** A narrow container uses the same presentation as a narrow viewport. */
    isDesktop?: boolean;
    forceLensOnNonDesktop?: boolean;
}

export interface UseReviewChatPresentationReturn {
    chatOpen: boolean;
    toggleChat: () => void;
    closeChat: () => void;
    minimizeChat: () => void;
    restoreChat: () => void;
    pinChat: () => void;
    unpinChat: () => void;
    isPinned: boolean;
    isMinimized: boolean;
    presentation: ReviewChatPresentation;
    isDesktop: boolean;
}

export function useReviewChatPresentation({
    target,
    supportsChat = true,
    forceLensOnNonDesktop = false,
    isDesktop: desktopOverride,
}: UseReviewChatPresentationOptions): UseReviewChatPresentationReturn {
    const { isDesktop: viewportDesktop } = useBreakpoint();
    const isDesktop = desktopOverride ?? viewportDesktop;
    const targetStorageId = useMemo(() => {
        if (!target) return '';
        return getReviewChatTargetStorageId(target);
    }, [target]);

    const readOpenState = useCallback(
        () => supportsChat && target ? readReviewChatOpen(target) : false,
        [supportsChat, target, targetStorageId],
    );

    const writeOpenState = useCallback((open: boolean) => {
        if (target) writeReviewChatOpen(target, open);
    }, [target, targetStorageId]);

    const [chatOpen, setChatOpen] = useState(readOpenState);
    const [isPinned, setIsPinned] = useState(() => (
        supportsChat && target
            ? isReviewChatPinned(target)
            : false
    ));
    const [isMinimized, setIsMinimized] = useState(() => (
        supportsChat && target
            ? readReviewChatMinimized(target)
            : false
    ));

    const presentation = resolveReviewChatPresentation({
        isDesktop,
        pinned: isPinned,
        forceLensOnNonDesktop,
    });

    useEffect(() => {
        if (!supportsChat) {
            setChatOpen(false);
            return;
        }
        setChatOpen(readOpenState());
    }, [supportsChat, target?.type, readOpenState]);

    useEffect(() => {
        if (!supportsChat || !target) {
            setIsPinned(false);
            return;
        }
        setIsPinned(isReviewChatPinned(target));
    }, [supportsChat, target, targetStorageId]);

    useEffect(() => {
        if (!supportsChat || !target) {
            setIsMinimized(false);
            return;
        }
        setIsMinimized(readReviewChatMinimized(target));
    }, [supportsChat, target, targetStorageId]);

    const toggleChat = useCallback(() => {
        if (!supportsChat) return;
        const next = !chatOpen;
        writeOpenState(next);
        setChatOpen(next);
        if (!next) {
            if (target) clearReviewChatMinimized(target);
            setIsMinimized(false);
        }
    }, [chatOpen, supportsChat, target, targetStorageId, writeOpenState]);

    const closeChat = useCallback(() => {
        setChatOpen(false);
        writeOpenState(false);
        if (target) clearReviewChatMinimized(target);
        setIsMinimized(false);
    }, [target, targetStorageId, writeOpenState]);

    const minimizeChat = useCallback(() => {
        if (!target || presentation !== 'lens') return;
        writeReviewChatMinimized(target, true);
        setIsMinimized(true);
    }, [presentation, target, targetStorageId]);

    const restoreChat = useCallback(() => {
        if (target) clearReviewChatMinimized(target);
        setIsMinimized(false);
    }, [target, targetStorageId]);

    const pinChat = useCallback(() => {
        if (!target) return;
        pinReviewChat(target);
        setIsPinned(true);
        setIsMinimized(false);
    }, [target, targetStorageId]);

    const unpinChat = useCallback(() => {
        if (!target) return;
        unpinReviewChat(target);
        setIsPinned(false);
    }, [target, targetStorageId]);

    return {
        chatOpen,
        toggleChat,
        closeChat,
        minimizeChat,
        restoreChat,
        pinChat,
        unpinChat,
        isPinned,
        isMinimized: presentation === 'lens' && isMinimized,
        presentation,
        isDesktop,
    };
}
