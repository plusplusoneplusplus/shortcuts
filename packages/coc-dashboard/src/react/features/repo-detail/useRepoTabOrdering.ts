/**
 * useRepoTabOrdering — owns repo-tab ordering state and mechanics.
 *
 * The pure order math lives in `../../repos/repoOrder`; this hook is the stateful shell around it, kept separate from
 * the tab-strip view so reordering can be reasoned about on its own.
 */

import { useCallback, useEffect, useState, type DragEvent as ReactDragEvent, type MutableRefObject } from 'react';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { moveRepoTabOrder, moveRepoTabOrderToIndex, sanitizeRepoTabOrder } from '../../repos/repoOrder';
import type { ToastContextValue } from '../../contexts/ToastContext';
import { getHorizontalDropPosition, getVerticalDropPosition, REPO_TAB_DRAG_MIME } from './repoTabModel';
import { getUserPreferences, patchUserPreferences, replaceUserPreferences } from '../../api/settings';
import { tr } from '../../../i18n';

export type RepoDropIndicator = { targetId: string; position: 'before' | 'after' } | null;

export interface UseRepoTabOrderingArgs {
    /** All repo ids (unordered) — used to sanitize saved orders. */
    repoIds: string[];
    /**
     * Ref to the repo ids in their currently-rendered flat order — used for move math at event time. A ref (not a
     * value) because the flat order is derived from this hook's own `repoTabOrder`, so reading it through a ref
     * avoids a render-time dependency cycle and keeps the drag callbacks stable.
     */
    allRepoIdsRef: MutableRefObject<string[]>;
    /** Global toast surface for persistence failures. */
    toast: ToastContextValue | null;
}

export interface UseRepoTabOrderingResult {
    groupOrder: string[];
    repoTabOrder: string[] | undefined;
    customizeRepoTabs: boolean;
    setCustomizeRepoTabs: (value: boolean) => void;
    draggedRepoId: string | null;
    repoDropIndicator: RepoDropIndicator;
    repoLiveMessage: string;
    enterCustomizeRepoTabs: () => void;
    resetRepoTabOrder: () => Promise<void>;
    moveRepoToIndex: (repoId: string, targetIndex: number) => void;
    startRepoDrag: (event: ReactDragEvent<HTMLElement>, repoId: string) => void;
    updateRepoDropTarget: (event: ReactDragEvent<HTMLElement>, targetId: string, orientation: 'horizontal' | 'vertical') => void;
    dropRepoOnTarget: (event: ReactDragEvent<HTMLElement>, targetId: string, orientation: 'horizontal' | 'vertical') => void;
    cancelRepoDrag: () => void;
}

export function useRepoTabOrdering({ repoIds, allRepoIdsRef, toast }: UseRepoTabOrderingArgs): UseRepoTabOrderingResult {
    const [groupOrder, setGroupOrder] = useState<string[]>([]);
    const [repoTabOrder, setRepoTabOrder] = useState<string[] | undefined>();
    const [customizeRepoTabs, setCustomizeRepoTabs] = useState(false);
    const [draggedRepoId, setDraggedRepoId] = useState<string | null>(null);
    const [repoDropIndicator, setRepoDropIndicator] = useState<RepoDropIndicator>(null);
    const [repoLiveMessage, setRepoLiveMessage] = useState('');

    useEffect(() => {
        let cancelled = false;
        getUserPreferences().then((prefs) => {
            if (!cancelled) {
                if (Array.isArray(prefs?.gitGroupOrder)) {
                    setGroupOrder(prefs.gitGroupOrder);
                }
                setRepoTabOrder(Array.isArray(prefs?.repoTabOrder) ? prefs.repoTabOrder : undefined);
            }
        }).catch((error) => {
            if (!cancelled) {
                console.warn('Failed to load repo tab preferences', error);
            }
        });
        return () => { cancelled = true; };
    }, []);

    const persistRepoTabOrder = useCallback(async (nextOrder: string[]) => {
        const sanitized = sanitizeRepoTabOrder(nextOrder, repoIds);
        setRepoTabOrder(sanitized);
        try {
            await patchUserPreferences({ repoTabOrder: sanitized });
        } catch (error) {
            console.warn('Failed to save repo tab order', error);
            toast?.addToast(tr('repoDetail.errorTheOrderWillStayFor', { error: getSpaCocClientErrorMessage(error, tr('repoDetail.failedToSaveRepoTabOrder')) }), 'error');
        }
    }, [repoIds, toast]);

    const finishRepoReorder = useCallback((nextOrder: string[]) => {
        setDraggedRepoId(null);
        setRepoDropIndicator(null);
        void persistRepoTabOrder(nextOrder);
        setRepoLiveMessage(tr('repoDetail.repositoryTabOrderUpdated'));
    }, [persistRepoTabOrder]);

    const resetRepoTabOrder = useCallback(async () => {
        setRepoTabOrder(undefined);
        try {
            const prefs = await getUserPreferences();
            const { repoTabOrder: _repoTabOrder, ...rest } = prefs;
            await replaceUserPreferences(rest);
            setCustomizeRepoTabs(false);
            toast?.addToast(tr('repoDetail.repoTabOrderReset'), 'success');
            setRepoLiveMessage(tr('repoDetail.repositoryTabOrderReset'));
        } catch (error) {
            console.warn('Failed to reset repo tab order', error);
            toast?.addToast(getSpaCocClientErrorMessage(error, tr('repoDetail.failedToResetRepoTabOrder')), 'error');
        }
    }, [toast]);

    const enterCustomizeRepoTabs = useCallback(() => {
        setCustomizeRepoTabs(true);
        setRepoLiveMessage(tr('repoDetail.repoTabCustomizeModeStarted'));
    }, []);

    useEffect(() => {
        const handler = () => enterCustomizeRepoTabs();
        window.addEventListener('coc-customize-repo-tabs', handler);
        return () => window.removeEventListener('coc-customize-repo-tabs', handler);
    }, [enterCustomizeRepoTabs]);

    useEffect(() => {
        if (!customizeRepoTabs && !draggedRepoId) {
            return;
        }
        const handler = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') {
                return;
            }
            event.preventDefault();
            setDraggedRepoId(null);
            setRepoDropIndicator(null);
            setCustomizeRepoTabs(false);
            setRepoLiveMessage(tr('repoDetail.repoTabCustomizeModeFinished'));
        };
        document.addEventListener('keydown', handler);
        return () => document.removeEventListener('keydown', handler);
    }, [customizeRepoTabs, draggedRepoId]);

    const moveRepoToIndex = useCallback((repoId: string, targetIndex: number) => {
        finishRepoReorder(moveRepoTabOrderToIndex(allRepoIdsRef.current, repoId, targetIndex));
    }, [allRepoIdsRef, finishRepoReorder]);

    const startRepoDrag = useCallback((event: ReactDragEvent<HTMLElement>, repoId: string) => {
        if (!customizeRepoTabs) {
            return;
        }
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData(REPO_TAB_DRAG_MIME, repoId);
        event.dataTransfer.setData('text/plain', repoId);
        setDraggedRepoId(repoId);
    }, [customizeRepoTabs]);

    const updateRepoDropTarget = useCallback((event: ReactDragEvent<HTMLElement>, targetId: string, orientation: 'horizontal' | 'vertical') => {
        if (!draggedRepoId || draggedRepoId === targetId) {
            return;
        }
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        setRepoDropIndicator({
            targetId,
            position: orientation === 'horizontal' ? getHorizontalDropPosition(event) : getVerticalDropPosition(event),
        });
    }, [draggedRepoId]);

    const dropRepoOnTarget = useCallback((event: ReactDragEvent<HTMLElement>, targetId: string, orientation: 'horizontal' | 'vertical') => {
        if (!draggedRepoId || draggedRepoId === targetId) {
            setDraggedRepoId(null);
            setRepoDropIndicator(null);
            return;
        }
        event.preventDefault();
        const sourceId = event.dataTransfer.getData(REPO_TAB_DRAG_MIME) || event.dataTransfer.getData('text/plain') || draggedRepoId;
        const position = repoDropIndicator?.targetId === targetId
            ? repoDropIndicator.position
            : (orientation === 'horizontal' ? getHorizontalDropPosition(event) : getVerticalDropPosition(event));
        finishRepoReorder(moveRepoTabOrder(allRepoIdsRef.current, sourceId, targetId, position));
    }, [allRepoIdsRef, draggedRepoId, finishRepoReorder, repoDropIndicator]);

    const cancelRepoDrag = useCallback(() => {
        setDraggedRepoId(null);
        setRepoDropIndicator(null);
    }, []);

    return {
        groupOrder,
        repoTabOrder,
        customizeRepoTabs,
        setCustomizeRepoTabs,
        draggedRepoId,
        repoDropIndicator,
        repoLiveMessage,
        enterCustomizeRepoTabs,
        resetRepoTabOrder,
        moveRepoToIndex,
        startRepoDrag,
        updateRepoDropTarget,
        dropRepoOnTarget,
        cancelRepoDrag,
    };
}
