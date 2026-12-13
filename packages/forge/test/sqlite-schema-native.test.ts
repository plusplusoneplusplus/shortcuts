import { describe, expect, it } from 'vitest';
import { NativeDatabase, processSchemaInfo } from '@plusplusoneplusplus/coc-native';
import { initializeDatabase, MIN_SUPPORTED_SCHEMA_VERSION, SCHEMA_VERSION, UnsupportedSchemaVersionError } from '../src/sqlite-schema';

describe('sqlite-schema over the native initializer', () => {
    it('mirrors the native schema version and floor', () => {
        expect(processSchemaInfo()).toEqual({ version: SCHEMA_VERSION, minSupportedVersion: MIN_SUPPORTED_SCHEMA_VERSION });
    });

    it('maps a refused database to UnsupportedSchemaVersionError with its version', () => {
        const db = new NativeDatabase(':memory:');
        try {
            db.exec('CREATE TABLE processes (id TEXT PRIMARY KEY)');
            db.pragma('user_version = 12');
            const error = (() => { try { initializeDatabase(db); } catch (e) { return e; } })();
            expect(error).toBeInstanceOf(UnsupportedSchemaVersionError);
            expect((error as UnsupportedSchemaVersionError).version).toBe(12);
        } finally {
            db.close();
        }
    });
});
