/**
 * Text of the settings that come from the config registry. The registry holds the English; other languages hold
 * theirs in `configSettings.json`, by config key.
 */
import type { AdminSettingDefinition, FeatureGroupSpec } from '@plusplusoneplusplus/coc-shared/coc';
import { lookupMessage } from '../../i18n';

const text = (key: string, english: string) => lookupMessage(`configSettings.${key}`) ?? english;

export function translateSetting(def: AdminSettingDefinition): AdminSettingDefinition {
    const ui = def.ui;
    if (!ui) return def;
    const control = ui.control?.type === 'select'
        ? { ...ui.control, options: ui.control.options.map(o => ({ ...o, label: text(`${def.key}.options.${o.value}`, o.label) })) }
        : ui.control;
    return { ...def, ui: { ...ui, control, label: text(`${def.key}.label`, ui.label), hint: text(`${def.key}.hint`, ui.hint) } };
}

export function settingGroupHeading(group: FeatureGroupSpec): string {
    return text(`group.${group.id}`, group.heading);
}
