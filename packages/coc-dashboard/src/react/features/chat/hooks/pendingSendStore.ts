const KEY = 'coc-pending-sends';
const active = new Set<string>();
interface PendingSend { id: string; draftKey: string; text: string }

function read(): PendingSend[] {
    return JSON.parse(sessionStorage.getItem(KEY) ?? '[]') as PendingSend[];
}

/** Save before clearing the composer. sessionStorage isolates each tab and survives reload. */
export function savePendingSend(draftKey: string, text: string): string {
    const id = crypto.randomUUID();
    sessionStorage.setItem(KEY, JSON.stringify([...read(), { id, draftKey, text }]));
    active.add(id);
    return id;
}

export function removePendingSend(id: string): void {
    sessionStorage.setItem(KEY, JSON.stringify(read().filter(item => item.id !== id)));
    active.delete(id);
}

/** Only a reload leaves saved requests without a live promise in this page. */
export function recoverPendingSends(draftKey: string, restore: (texts: string[]) => void): void {
    const saved = read();
    const recover = saved.filter(item => item.draftKey === draftKey && !active.has(item.id));
    if (recover.length) {
        restore(recover.map(item => item.text));
        sessionStorage.setItem(KEY, JSON.stringify(saved.filter(item => !recover.includes(item))));
    }
}
