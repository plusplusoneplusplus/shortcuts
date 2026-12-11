import './styles.css';

async function settle<T>(name: string, run: () => Promise<T>): Promise<[string, T | string]> {
    try {
        return [name, await run()];
    } catch (error) {
        return [name, `error: ${error instanceof Error ? error.message : String(error)}`];
    }
}

async function main(): Promise<void> {
    const checks = await Promise.all([
        settle('lazyChunk', async () => (await import('./lazy-panel')).panelLabel),
        settle('worker', () => new Promise<number>((resolve, reject) => {
            const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
            worker.onmessage = event => { resolve(event.data as number); worker.terminate(); };
            worker.onerror = event => reject(new Error(event.message || 'worker failed'));
            worker.postMessage([6, 7]);
        })),
        settle('wasm', async () => {
            const { instance } = await WebAssembly.instantiateStreaming(fetch(new URL('./add.wasm', import.meta.url)));
            return (instance.exports.add as (a: number, b: number) => number)(2, 3);
        }),
        settle('css', async () => getComputedStyle(document.getElementById('title')!).color),
    ]);
    const report = Object.fromEntries(checks);
    document.getElementById('report')!.textContent = JSON.stringify(report, null, 2);
    await fetch('/report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(report) });
}

void main();
