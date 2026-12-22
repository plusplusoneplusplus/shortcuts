import { useEffect, useMemo, useState } from 'react';
import { ChatService } from '@plusplusoneplusplus/coc-api';
import { startLiveRead } from '../../api/liveRead';
import { createRpcClient, rpcTargetForBaseUrl } from '../../api/rpc';
import type { SandboxUsageSource } from './useServerSandboxUsage';

export interface ServerTaskCounts {
    running: number;
    queued: number;
}

const sourceKey = (source: SandboxUsageSource) => `${source.id}=${source.apiBase}`;

/** Read queue counts separately from health, only for servers known to be online. */
export function useServerTaskCounts(sources: SandboxUsageSource[]): Record<string, ServerTaskCounts> {
    const [counts, setCounts] = useState<Record<string, ServerTaskCounts>>({});
    const key = sources.map(sourceKey).join('\n');
    const stable = useMemo(() => sources, [key]);

    useEffect(() => {
        let cancelled = false;
        const controllers = new Set<AbortController>();
        setCounts({});
        const poll = async () => {
            await Promise.all(stable.map(async source => {
                const controller = new AbortController();
                controllers.add(controller);
                const timer = setTimeout(() => controller.abort(), 5_000);
                try {
                    const target = source.fetch ? source : rpcTargetForBaseUrl(source.apiBase.replace(/\/api$/, ''));
                    const response = await createRpcClient(ChatService, target).getQueue(
                        { statsOnly: true }, { signal: controller.signal },
                    );
                    if (!cancelled) {
                        setCounts(prev => {
                            const next = { ...prev };
                            if (response.queue?.stats) {
                                next[sourceKey(source)] = { running: response.queue.stats.running, queued: response.queue.stats.queued };
                            } else {
                                delete next[sourceKey(source)];
                            }
                            return next;
                        });
                    }
                } catch {
                    if (!cancelled) {
                        setCounts(prev => {
                            const next = { ...prev };
                            delete next[sourceKey(source)];
                            return next;
                        });
                    }
                } finally {
                    clearTimeout(timer);
                    controllers.delete(controller);
                }
            }));
        };
        const live = startLiveRead({ read: poll, everyMs: 30_000, inAdmin: true });
        return () => {
            cancelled = true;
            live.stop();
            for (const controller of controllers) { controller.abort(); }
        };
    }, [stable]);

    return useMemo(() => Object.fromEntries(stable.flatMap(source => {
        const value = counts[sourceKey(source)];
        return value ? [[source.id, value]] : [];
    })), [stable, counts]);
}
