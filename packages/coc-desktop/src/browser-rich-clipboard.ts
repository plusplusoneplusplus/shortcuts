export interface RichClipboard {
    isEmpty(): Promise<boolean>;
    write(data: { html: string; text: string }): Promise<void>;
}

/** One desktop-process barrier across all owners, engines and workspace queues. */
let tail: Promise<void> = Promise.resolve();

export async function withRichClipboard<T>(
    clipboard: RichClipboard, html: string, text: string, replace: boolean, signal: AbortSignal,
    operation: (write: () => Promise<void>) => Promise<T>,
): Promise<T> {
    const execution = tail.then(async () => {
        signal.throwIfAborted();
        if (!replace && !await clipboard.isEmpty()) {
            throw new Error('Clipboard is not empty; authorize replaceClipboard to replace it. Existing contents are not restored.');
        }
        return operation(async () => {
            signal.throwIfAborted();
            if (!replace && !await clipboard.isEmpty()) throw new Error('Clipboard changed before paste; nothing was written');
            signal.throwIfAborted();
            await clipboard.write({ html, text });
        });
    });
    tail = execution.then(() => {}, () => {});
    return execution;
}
