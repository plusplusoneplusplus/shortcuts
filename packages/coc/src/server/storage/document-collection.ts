/**
 * Generic JSON-record storage in the shared `processes.db`.
 *
 * Small app-state stores that are "a list of JSON records per workspace" keep
 * their records in one `documents` table instead of hand-rolled JSON files:
 *
 *   documents(collection, workspace_id, id, json, updated_at)
 *
 * Each store names its own collection. A store that needs real queries gets its
 * own table later; this one only does key lookups and per-workspace listing.
 * The `documents` snapshot domain clears the whole table on wipe.
 */

import * as fs from 'fs';
import type { NativeDatabase, NativeStatement } from '@plusplusoneplusplus/coc-native';
import { getServerLogger } from '../logging/server-logger';

export const DOCUMENTS_TABLE = 'documents';

const CREATE_TABLE = `
    CREATE TABLE IF NOT EXISTS ${DOCUMENTS_TABLE} (
        collection TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        id TEXT NOT NULL,
        json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (collection, workspace_id, id)
    )
`;

/** Create the `documents` table if it is missing. Idempotent. */
export function ensureDocumentsTable(db: NativeDatabase): void {
    db.exec(CREATE_TABLE);
}

export class DocumentCollection<T> {
    private readonly stmtGet: NativeStatement;
    private readonly stmtList: NativeStatement;
    private readonly stmtListIds: NativeStatement;
    private readonly stmtPut: NativeStatement;
    private readonly stmtDelete: NativeStatement;
    private readonly stmtCount: NativeStatement;

    constructor(
        private readonly db: NativeDatabase,
        readonly collection: string,
        private readonly now: () => number = Date.now,
    ) {
        ensureDocumentsTable(db);
        this.stmtGet = db.prepare(`SELECT json FROM ${DOCUMENTS_TABLE} WHERE collection = ? AND workspace_id = ? AND id = ?`);
        this.stmtList = db.prepare(`SELECT json FROM ${DOCUMENTS_TABLE} WHERE collection = ? AND workspace_id = ? ORDER BY id`);
        this.stmtListIds = db.prepare(`SELECT id FROM ${DOCUMENTS_TABLE} WHERE collection = ? AND workspace_id = ? ORDER BY id`);
        this.stmtPut = db.prepare(`
            INSERT INTO ${DOCUMENTS_TABLE} (collection, workspace_id, id, json, updated_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (collection, workspace_id, id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at
        `);
        this.stmtDelete = db.prepare(`DELETE FROM ${DOCUMENTS_TABLE} WHERE collection = ? AND workspace_id = ? AND id = ?`);
        this.stmtCount = db.prepare(`SELECT COUNT(*) AS n FROM ${DOCUMENTS_TABLE} WHERE collection = ? AND workspace_id = ?`);
    }

    get(workspaceId: string, id: string): T | undefined {
        const row = this.stmtGet.get<{ json: string }>(this.collection, workspaceId, id);
        return row ? JSON.parse(row.json) as T : undefined;
    }

    /** Every record in the workspace, ordered by id. */
    list(workspaceId: string): T[] {
        return this.stmtList.all<{ json: string }>(this.collection, workspaceId).map(row => JSON.parse(row.json) as T);
    }

    /** Every workspace id that holds at least one record, sorted. */
    listWorkspaceIds(): string[] {
        return this.db.prepare(`SELECT DISTINCT workspace_id FROM ${DOCUMENTS_TABLE} WHERE collection = ? ORDER BY workspace_id`)
            .all<{ workspace_id: string }>(this.collection).map(row => row.workspace_id);
    }

    /** Every record id in the workspace, in order, without reading the records. */
    listIds(workspaceId: string): string[] {
        return this.stmtListIds.all<{ id: string }>(this.collection, workspaceId).map(row => row.id);
    }

    put(workspaceId: string, id: string, value: T): void {
        this.stmtPut.run(this.collection, workspaceId, id, JSON.stringify(value), this.now());
    }

    /** Returns whether a record was removed. */
    delete(workspaceId: string, id: string): boolean {
        return this.stmtDelete.run(this.collection, workspaceId, id).changes > 0;
    }

    /** Transactional read-modify-write. Returning `undefined` deletes the record. */
    update(workspaceId: string, id: string, change: (current: T | undefined) => T | undefined): T | undefined {
        return this.db.transaction(() => {
            const next = change(this.get(workspaceId, id));
            if (next === undefined) this.delete(workspaceId, id);
            else this.put(workspaceId, id, next);
            return next;
        })();
    }

    /** Delete records in every workspace last written before `cutoffMs`. Returns how many were removed. */
    deleteOlderThan(cutoffMs: number): number {
        return this.db.prepare(`DELETE FROM ${DOCUMENTS_TABLE} WHERE collection = ? AND updated_at < ?`)
            .run(this.collection, cutoffMs).changes;
    }

    /** Run several writes atomically. */
    transaction<R>(fn: () => R): R {
        return this.db.transaction(fn)();
    }

    /**
     * One-time import of a legacy JSON file for a workspace. When the file
     * exists, `read` parses it into records, they are written in one
     * transaction (only if the workspace has none yet), and the file is
     * deleted. A file that fails to parse is left in place and logged, so no
     * data is lost.
     */
    importLegacyFile(workspaceId: string, filePath: string, read: (raw: unknown) => Array<[string, T]>): void {
        if (!fs.existsSync(filePath)) return;
        let records: Array<[string, T]>;
        try {
            records = read(JSON.parse(fs.readFileSync(filePath, 'utf-8')));
        } catch (error) {
            getServerLogger().warn({ err: error, collection: this.collection, workspaceId },
                '[DocumentCollection] Could not import legacy JSON; leaving the file in place');
            return;
        }
        this.transaction(() => {
            const empty = (this.stmtCount.get<{ n: number }>(this.collection, workspaceId)?.n ?? 0) === 0;
            if (empty) for (const [id, value] of records) this.put(workspaceId, id, value);
        });
        fs.rmSync(filePath, { force: true });
    }
}
