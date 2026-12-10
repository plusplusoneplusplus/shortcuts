export const SHELL_OUTPUT_PAGE_CHARS = 32 * 1024;
export const SHELL_OUTPUT_MAX_BYTES = 8 * 1024 * 1024;

export interface ShellOutputPages {
    offsets: number[];
    bytes: number;
    oversized: boolean;
    truncationNotice: boolean;
}

/** Bound layout work and yield between chunks, including for a single huge line. */
export async function prepareShellOutput(text: string, signal: AbortSignal): Promise<ShellOutputPages> {
    const offsets = [0];
    const encoder = new TextEncoder();
    let bytes = 0;
    let truncationNotice = false;
    let start = 0;
    while (start < text.length) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        signal.throwIfAborted();
        let end = Math.min(start + SHELL_OUTPUT_PAGE_CHARS, text.length);
        const last = text.charCodeAt(end - 1);
        if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
        const chunk = text.slice(start, end);
        const encoded = encoder.encode(chunk);
        truncationNotice ||= /truncat(?:ed|ion)/i.test(text.slice(Math.max(0, start - 128), end));
        if (bytes + encoded.length > SHELL_OUTPUT_MAX_BYTES) {
            const remaining = SHELL_OUTPUT_MAX_BYTES - bytes;
            // Streaming decode omits an incomplete final UTF-8 code point.
            const prefix = new TextDecoder('utf-8', { ignoreBOM: true }).decode(encoded.subarray(0, remaining), { stream: true });
            if (prefix.length) offsets.push(start + prefix.length);
            bytes += encoder.encode(prefix).length;
            return { offsets, bytes, oversized: true, truncationNotice };
        }
        bytes += encoded.length;
        offsets.push(end);
        start = end;
    }
    return { offsets, bytes, oversized: false, truncationNotice };
}
