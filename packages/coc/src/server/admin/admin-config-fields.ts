/**
 * The single source of truth for admin-editable settings lives in
 * `config/admin-setting-definitions.ts`. This module derives the
 * validate/apply field specs consumed by the RuntimeConfigService (written
 * through SettingService.UpdateSettings at SERVER scope). Do not add fields here — add ONE definition
 * entry in admin-setting-definitions.ts instead.
 */

import type { CLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { type AdminConfigFieldRuntime } from '@plusplusoneplusplus/coc-shared/coc';
import { ADMIN_SETTING_DEFINITIONS, applyAdminSettingValue, validateAdminSettingValue } from '@plusplusoneplusplus/coc-native';

export type { AdminConfigFieldRuntime };

export interface AdminConfigFieldSpec {
    /** Flat key, e.g. 'cron.enabled' */
    key: string;
    /** Runtime behavior: 'live' (immediate), 'reloadable', or 'restartRequired' */
    runtime: AdminConfigFieldRuntime;
    /** Return an error message string if invalid, undefined if valid */
    validate: (value: unknown) => string | undefined;
    /** Write the (already-validated) value into the CLIConfig that will be persisted */
    apply: (config: CLIConfig, value: unknown) => void;
}

/**
 * All admin-editable config fields.
 * The admin handler derives editableKeys, validation, and merge entirely from this list.
 */
export const ADMIN_CONFIG_FIELDS: readonly AdminConfigFieldSpec[] = ADMIN_SETTING_DEFINITIONS.map(def => ({
    key: def.key,
    runtime: def.runtime,
    validate: (value: unknown) => validateAdminSettingValue(def, value),
    apply: (config: CLIConfig, value: unknown) => applyAdminSettingValue(config, def, value),
}));

/** Flat keys SettingService accepts at SERVER scope — derived from the registry. */
export const ADMIN_EDITABLE_KEYS: readonly string[] = ADMIN_CONFIG_FIELDS.map(f => f.key);
