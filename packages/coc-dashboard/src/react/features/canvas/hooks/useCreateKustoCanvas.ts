/**
 * useCreateKustoCanvas — create a blank Kusto canvas, prefilling cluster/database from the workspace's most recent
 * Kusto canvas.
 *
 * The prefill is best-effort: a failed list/get falls back to an empty seed rather than blocking creation.
 */

import { useCallback, useState } from 'react';
import type { CocClient } from '../../../api/coc-client';
import type { File } from '@plusplusoneplusplus/coc-api';
import { buildBlankKustoContent, extractKustoSeed, pickLatestKustoCanvas } from '../kustoCreate';
import { canvasIdOf, chatIdOf, createCanvas, getCanvas, listCanvases, type CanvasDoc } from '../canvasRecords';
import { tr } from '../../../../i18n';

export interface UseCreateKustoCanvasOptions {
    client: CocClient;
    workspaceId: string;
    canvasRef: React.MutableRefObject<CanvasDoc | null>;
    availableCanvases: File[];
    onCanvasCreated?: (canvasId: string) => void;
    onSelectCanvas?: (canvasId: string) => void;
    notify: (message: string, kind: 'error' | 'info') => void;
}

export interface CreateKustoCanvas {
    creating: boolean;
    create: () => Promise<void>;
}

export function useCreateKustoCanvas({
    client, workspaceId, canvasRef, availableCanvases, onCanvasCreated, onSelectCanvas, notify,
}: UseCreateKustoCanvasOptions): CreateKustoCanvas {
    const [creating, setCreating] = useState(false);

    const create = useCallback(async () => {
        if (creating) return;
        setCreating(true);
        try {
            let seed = { clusterUrl: '', database: '' };
            try {
                const all = await listCanvases(client, workspaceId);
                const latest = pickLatestKustoCanvas(all);
                if (latest) {
                    const full = await getCanvas(client, workspaceId, canvasIdOf(latest));
                    seed = extractKustoSeed(full.content);
                }
            } catch {
                // Prefill is best-effort — fall back to an empty seed.
            }
            const chatId = chatIdOf(canvasRef.current)
                ?? availableCanvases.map(chatIdOf).find(Boolean);
            const created = await createCanvas(client, workspaceId, {
                format: 'kusto',
                name: 'Kusto Query',
                content: buildBlankKustoContent(seed),
                ...(chatId ? { chatId } : {}),
            });
            onCanvasCreated?.(canvasIdOf(created));
            onSelectCanvas?.(canvasIdOf(created));
        } catch {
            notify(tr('canvas.failedToCreateKustoQuery'), 'error');
        } finally {
            setCreating(false);
        }
    }, [creating, client, workspaceId, availableCanvases, onCanvasCreated, onSelectCanvas, notify]);

    return { creating, create };
}
