/**
 * Speech-to-text through a running Microsoft Foundry Local service.
 *
 * Only a loopback endpoint is accepted, so audio stays on this machine. The
 * endpoint is discovered with `foundry service status`, whose output names the
 * service URL; Foundry Local picks its port at start-up.
 */

import { execFile } from 'child_process';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const STATUS_TIMEOUT_MS = 10_000;

/** Pull the first loopback http(s) base URL out of `foundry service status` output. */
export function parseFoundryEndpoint(output: string): string | undefined {
    for (const match of output.matchAll(/https?:\/\/[^\s"'<>]+/g)) {
        try {
            const url = new URL(match[0]);
            if (LOOPBACK_HOSTS.has(url.hostname)) return `${url.protocol}//${url.host}`;
        } catch { /* not a URL */ }
    }
    return undefined;
}

export function discoverFoundryEndpoint(): Promise<string | undefined> {
    return new Promise((resolve) => {
        execFile('foundry', ['service', 'status'], { timeout: STATUS_TIMEOUT_MS, windowsHide: true }, (err, stdout, stderr) => {
            if (err && !stdout) { resolve(undefined); return; }
            resolve(parseFoundryEndpoint(`${stdout}\n${stderr}`));
        });
    });
}

/** Choose the loaded model whose id matches the configured alias, else any Whisper model. */
export function pickFoundryWhisperModel(ids: readonly string[], preferred: string): string | undefined {
    const want = preferred.toLowerCase();
    return ids.find(id => id.toLowerCase() === want)
        ?? ids.find(id => id.toLowerCase().includes(want))
        ?? ids.find(id => id.toLowerCase().includes('whisper'));
}

export interface FoundryTranscribeOptions {
    endpoint: string;
    model: string;
    wav: Buffer;
    /** Context text before the clip (the transcription API's `prompt`). */
    prompt?: string;
    fetchImpl?: typeof fetch;
}

export async function transcribeWithFoundry(opts: FoundryTranscribeOptions): Promise<string> {
    const url = new URL(opts.endpoint);
    if (!LOOPBACK_HOSTS.has(url.hostname)) {
        throw new Error('Foundry Local endpoint must be on localhost');
    }
    const fetchImpl = opts.fetchImpl ?? fetch;
    const modelsRes = await fetchImpl(`${opts.endpoint}/v1/models`);
    const models = modelsRes.ok ? await modelsRes.json() as { data?: Array<{ id?: string }> } : {};
    const ids = (models.data ?? []).map(m => m.id).filter((id): id is string => typeof id === 'string');
    const model = pickFoundryWhisperModel(ids, opts.model);
    if (!model) {
        throw new Error(`No Whisper model is available in Foundry Local. Download one first, for example: foundry model download ${opts.model}`);
    }
    const form = new FormData();
    form.append('model', model);
    form.append('file', new Blob([new Uint8Array(opts.wav)], { type: 'audio/wav' }), 'clip.wav');
    if (opts.prompt) form.append('prompt', opts.prompt);
    const res = await fetchImpl(`${opts.endpoint}/v1/audio/transcriptions`, { method: 'POST', body: form });
    const body = await res.text();
    if (!res.ok) throw new Error(`Foundry Local transcription failed: HTTP ${res.status}`);
    try {
        const parsed = JSON.parse(body) as { text?: unknown };
        if (typeof parsed.text === 'string') return parsed.text.trim();
    } catch { /* plain-text response */ }
    return body.trim();
}
