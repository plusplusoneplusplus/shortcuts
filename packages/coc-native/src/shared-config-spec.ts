import type { AdminSettingValueSpec, SettingSpec, SettingLeaf, SpecTree } from './generated-setting-types';

const LEAF = Symbol('nativeConfigSettingLeaf');
type RequiredDefault<D> = [D] extends [undefined] ? false : true;
type ValueType<V> = V extends { kind: 'boolean' } ? boolean : V extends { kind: 'string' } ? string
    : V extends { kind: 'number' } ? number : V extends { kind: 'enum'; values: readonly (infer E)[] } ? E : unknown;

export function setting<V extends AdminSettingValueSpec, D>(
    spec: Omit<SettingSpec, 'value' | 'default'> & { value: V; default: D },
): SettingLeaf<ValueType<V>, ValueType<V>, RequiredDefault<D>> {
    return { ...spec, [LEAF]: true } as unknown as SettingLeaf<ValueType<V>, ValueType<V>, RequiredDefault<D>>;
}
export function typed<File, Resolved = File>() {
    return <L extends SettingLeaf>(leaf: L) => leaf as SettingLeaf<File, Resolved, L['__types']['required']>;
}
export function isSettingLeaf(node: SpecTree[string]): node is SettingLeaf {
    return (node as { [LEAF]?: boolean })[LEAF] === true;
}
