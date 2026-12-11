import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { getRepoDataPath } from '../paths';
import { DocumentCollection } from '../storage/document-collection';

/** Legacy pin type names. The pin store is open: any task-group type pins under its own type string. */
export const GROUP_PIN_TYPES = ['ralph-session', 'for-each-run', 'map-reduce-run'] as const;

export type GroupPinType = typeof GROUP_PIN_TYPES[number] | (string & {});

export interface GroupPin {
    type: GroupPinType;
    groupId: string;
    pinnedAt: string;
}

/** Legacy per-workspace JSON file, imported once into the `documents` table. */
const LEGACY_GROUP_PINS_FILE = 'group-pins.json';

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
 * shared `documents` table. A workspace's legacy `group-pins.json` is imported
 * once on first access and then deleted.
 */
export class GroupPinStore {
    private readonly pins: DocumentCollection<GroupPin>;
    private readonly imported = new Set<string>();

    constructor(db: NativeDatabase, private readonly dataDir: string) {
        this.pins = new DocumentCollection<GroupPin>(db, 'group-pins');
    }

    listPins(workspaceId: string): GroupPin[] {
        this.importLegacy(workspaceId);
        return sortPins(this.pins.list(workspaceId));
    }

    setPin(workspaceId: string, type: GroupPinType, groupId: string, pinnedAt: string): GroupPin {
        this.importLegacy(workspaceId);
        const pin: GroupPin = { type, groupId, pinnedAt };
        this.pins.put(workspaceId, groupPinStoreKey(type, groupId), pin);
        return pin;
    }

    clearPin(workspaceId: string, type: GroupPinType, groupId: string): void {
        this.importLegacy(workspaceId);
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
        this.importLegacy(workspaceId);
        this.pins.transaction(() => {
            for (const entry of entries) {
                const key = groupPinStoreKey(entry.type, entry.groupId);
                const pin = this.pins.get(workspaceId, key);
                if (pin) this.pins.put(workspaceId, key, { ...pin, pinnedAt: entry.pinnedAt });
            }
        });
        return sortPins(this.pins.list(workspaceId));
    }

    private importLegacy(workspaceId: string): void {
        if (this.imported.has(workspaceId)) return;
        this.pins.importLegacyFile(workspaceId, getRepoDataPath(this.dataDir, workspaceId, LEGACY_GROUP_PINS_FILE), raw => {
            const state = raw as { workspaceId?: unknown; pins?: unknown };
            if (state.workspaceId !== workspaceId || !Array.isArray(state.pins)) {
                throw new Error(`Invalid group pin state for ${workspaceId}`);
            }
            return state.pins.map(validatePin).map(pin => [groupPinStoreKey(pin.type, pin.groupId), pin]);
        });
        this.imported.add(workspaceId);
    }
}

function validatePin(value: unknown): GroupPin {
    if (!value || typeof value !== 'object') {
        throw new Error('Invalid group pin entry');
    }
    const pin = value as Partial<GroupPin>;
    if (!isGroupPinType(pin.type)) {
        throw new Error('Invalid group pin type');
    }
    const groupId = normalizeGroupId(pin.groupId);
    if (!groupId) {
        throw new Error('Invalid group pin groupId');
    }
    if (typeof pin.pinnedAt !== 'string' || pin.pinnedAt.trim().length === 0) {
        throw new Error('Invalid group pin pinnedAt');
    }
    return {
        type: pin.type,
        groupId,
        pinnedAt: pin.pinnedAt,
    };
}

function groupPinStoreKey(type: string, groupId: string): string {
    return JSON.stringify([type, groupId]);
}

function sortPins(pins: GroupPin[]): GroupPin[] {
    return [...pins].sort((a, b) => b.pinnedAt.localeCompare(a.pinnedAt));
}
