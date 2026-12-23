import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { DocumentCollection } from '@plusplusoneplusplus/coc-native';

/** Legacy pin type names. The pin store is open: any task-group type pins under its own type string. */
export const GROUP_PIN_TYPES = ['ralph-session'] as const;

export type GroupPinType = typeof GROUP_PIN_TYPES[number] | (string & {});

export interface GroupPin {
    type: GroupPinType;
    groupId: string;
    pinnedAt: string;
}

/**
 * Any non-empty type string is a valid pin type — the legacy literal names
 * and registered task-group types share the same open namespace.
 */
export function normalizeGroupPinType(value: unknown): GroupPinType | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

export function isGroupPinType(value: unknown): value is GroupPinType {
    return normalizeGroupPinType(value) !== undefined;
}

export function normalizeGroupId(groupId: unknown): string | undefined {
    if (typeof groupId !== 'string') return undefined;
    const trimmed = groupId.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Per-workspace group pins, one `group-pins` record per (type, groupId) in the
 * shared `documents` table.
 */
export class GroupPinStore {
    private readonly pins: DocumentCollection<GroupPin>;

    constructor(db: NativeDatabase) {
        this.pins = new DocumentCollection<GroupPin>(db, 'group-pins');
    }

    listPins(workspaceId: string): GroupPin[] {
        return sortPins(this.pins.list(workspaceId));
    }

    setPin(workspaceId: string, type: GroupPinType, groupId: string, pinnedAt: string): GroupPin {
        const pin: GroupPin = { type, groupId, pinnedAt };
        this.pins.put(workspaceId, groupPinStoreKey(type, groupId), pin);
        return pin;
    }

    clearPin(workspaceId: string, type: GroupPinType, groupId: string): void {
        this.pins.delete(workspaceId, groupPinStoreKey(type, groupId));
    }

    /**
     * Rewrite `pinnedAt` on existing pins only (never pins as a side effect).
     * Returns the full, re-sorted pin list.
     */
    setPinOrder(
        workspaceId: string,
        entries: Array<{ type: GroupPinType; groupId: string; pinnedAt: string }>,
    ): GroupPin[] {
        this.pins.transaction(() => {
            for (const entry of entries) {
                const key = groupPinStoreKey(entry.type, entry.groupId);
                const pin = this.pins.get(workspaceId, key);
                if (pin) this.pins.put(workspaceId, key, { ...pin, pinnedAt: entry.pinnedAt });
            }
        });
        return sortPins(this.pins.list(workspaceId));
    }
}

function groupPinStoreKey(type: string, groupId: string): string {
    return JSON.stringify([type, groupId]);
}

function sortPins(pins: GroupPin[]): GroupPin[] {
    return [...pins].sort((a, b) => b.pinnedAt.localeCompare(a.pinnedAt));
}
