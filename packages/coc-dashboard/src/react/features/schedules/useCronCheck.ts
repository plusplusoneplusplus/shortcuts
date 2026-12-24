import { useEffect, useState } from 'react';
import { schedulesApi } from '../../api/automations';

export type CronCheckState =
    | { state: 'checking'; error?: undefined }
    | { state: 'failed'; error?: undefined }
    | { state: 'invalid'; error: string }
    | { state: 'ok'; error?: undefined; text: string; nextRun: string | null; timeZone: string };

const DEBOUNCE_MS = 250;

/**
 * Asks the server whether `expression` is a cron it will accept. The server is the only judge, so the form and the
 * API can never disagree. Not 'ok' while a check is pending or when it could not be made.
 */
export function useCronCheck(client: Parameters<typeof schedulesApi>[0], expression: string, enabled: boolean): CronCheckState {
    const [result, setResult] = useState<{ expression: string; check: CronCheckState } | null>(null);
    useEffect(() => {
        if (!enabled) return;
        const controller = new AbortController();
        const timer = setTimeout(() => {
            schedulesApi(client).checkCron(expression, { signal: controller.signal }).then(
                res => setResult({
                    expression,
                    check: res.error ? { state: 'invalid', error: res.error }
                        : { state: 'ok', text: res.text, nextRun: res.nextRun, timeZone: res.timeZone },
                }),
                () => { if (!controller.signal.aborted) setResult({ expression, check: { state: 'failed' } }); },
            );
        }, DEBOUNCE_MS);
        return () => { clearTimeout(timer); controller.abort(); };
    }, [client, expression, enabled]);
    return result && result.expression === expression ? result.check : { state: 'checking' };
}
