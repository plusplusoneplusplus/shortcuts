import type { ChatAttachment } from '../../../types/attachments';
import type { AttachedContextItem } from './useAttachedContext';

const KEY = 'coc-pending-sends';
const active = new Set<string>();
const memory = new Map<string, PendingSend>();
const removed = new Set<string>();
const recoveredAttachments = new Map<string, ComposerAttachments[]>();
const recoveryText = new Map<string, string>();
export interface ComposerAttachments {
    files: ChatAttachment[];
    paste: string | null;
    context: AttachedContextItem[];
}
interface PendingSend { id: string; draftKey: string; text: string }

function read(): PendingSend[] {
    let saved: PendingSend[] = [];
    try {
        const parsed: unknown = JSON.parse(sessionStorage.getItem(KEY) ?? '[]');
        if (!Array.isArray(parsed)) throw new Error('Invalid pending chat message storage');
        saved = parsed.filter((item): item is PendingSend => item && typeof item.id === 'string'
            && typeof item.draftKey === 'string' && typeof item.text === 'string');
    } catch (error) {
        console.warn('Pending chat messages are kept in memory; session storage is unavailable', error);
    }
    return [...new Map([...saved, ...memory.values()].map(item => [item.id, item])).values()]
        .filter(item => !removed.has(item.id));
}

function write(items: PendingSend[]): void {
    try {
        sessionStorage.setItem(KEY, JSON.stringify(items));
        removed.clear();
    } catch (error) {
        console.warn('Pending chat messages could not be saved across reloads', error);
    }
}

/** Save before clearing the composer. sessionStorage isolates each tab and survives reload. */
export function savePendingSend(draftKey: string, text: string): string {
    const id = `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    memory.set(id, { id, draftKey, text });
    active.add(id);
    write(read());
    return id;
}

export function removePendingSend(id: string): void {
    removed.add(id);
    memory.delete(id);
    recoveryText.delete(id);
    active.delete(id);
    write(read());
}

export function releasePendingSend(id: string, text?: string): void {
    active.delete(id);
    if (text !== undefined) recoveryText.set(id, text);
}

export function keepPendingAttachments(draftKey: string, attachments: ComposerAttachments): void {
    recoveredAttachments.set(draftKey, [...(recoveredAttachments.get(draftKey) ?? []), attachments]);
}

export function takePendingAttachments(draftKey: string): ComposerAttachments[] {
    const attachments = recoveredAttachments.get(draftKey) ?? [];
    recoveredAttachments.delete(draftKey);
    return attachments;
}

/** Recover requests lost on reload or failed after their chat was left. */
export function recoverPendingSends(draftKey: string, restore: (texts: string[]) => void): void {
    const saved = read();
    const recover = saved.filter(item => item.draftKey === draftKey && !active.has(item.id));
    if (recover.length) {
        restore(recover.map(item => recoveryText.get(item.id) ?? item.text));
        for (const item of recover) removePendingSend(item.id);
    }
}
