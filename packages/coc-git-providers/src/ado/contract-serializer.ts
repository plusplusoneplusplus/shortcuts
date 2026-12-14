/**
 * `azure-devops-node-api`'s `ContractSerializer.deserialize` and
 * `ClientApiBase.formatResponse`: a JSON response becomes what the SDK
 * returned. Date fields become `Date`s, enum names (`"active"`,
 * `"succeeded, failed"`) become their numbers, and a `{ count, value }`
 * collection becomes its array. The metadata is generated in `contracts.ts`.
 */

export interface ContractEnum {
    enumValues: Record<string, number>;
}

export interface ContractField {
    isArray?: boolean;
    isDate?: boolean;
    isDictionary?: boolean;
    dictionaryKeyIsDate?: boolean;
    dictionaryValueIsDate?: boolean;
    enumType?: ContractEnum;
    typeInfo?: ContractType;
    dictionaryKeyEnumType?: ContractEnum;
    dictionaryValueEnumType?: ContractEnum;
    dictionaryValueTypeInfo?: ContractType;
}

export interface ContractType {
    fields: Record<string, ContractField>;
}

type Dict = Record<string, unknown>;

function translateDate(value: unknown): unknown {
    return typeof value === 'string' ? new Date(value) : value;
}

function translateEnum(enumType: ContractEnum, value: unknown): unknown {
    if (typeof value !== 'string') return value;
    let result = 0;
    for (const part of value.split(',')) {
        const name = part.replace(/^\s+|\s+$/g, '');
        if (!name) continue;
        let resolved = enumType.enumValues[name];
        if (!resolved) {
            const lower = name.toLowerCase();
            if (lower !== name) {
                for (const [candidate, number] of Object.entries(enumType.enumValues)) {
                    if (candidate.toLowerCase() === lower) {
                        resolved = number;
                        break;
                    }
                }
            }
        }
        if (resolved) result |= resolved;
    }
    return result;
}

function translateArray(array: unknown[], type: ContractType): unknown[] {
    for (let i = 0; i < array.length; i++) {
        const item = array[i];
        array[i] = Array.isArray(item) ? translateArray(item, type) : translateObject(item, type);
    }
    return array;
}

function translateObject(value: unknown, type: ContractType): unknown {
    if (value && type.fields) {
        const object = value as Dict;
        for (const [name, field] of Object.entries(type.fields)) {
            const current = object[name];
            const translated = translateField(current, field);
            if (current !== translated) object[name] = translated;
        }
    }
    return value;
}

function translateField(value: unknown, field: ContractField): unknown {
    if (!value) return value;
    if (field.isArray) {
        if (!Array.isArray(value)) return value;
        for (let i = 0; i < value.length; i++) {
            const item = value[i];
            if (field.isDate) value[i] = translateDate(item);
            else if (field.enumType) value[i] = translateEnum(field.enumType, item);
            else if (field.typeInfo) {
                value[i] = Array.isArray(item) ? translateArray(item, field.typeInfo) : translateObject(item, field.typeInfo);
            }
        }
        return value;
    }
    if (field.isDictionary) {
        let modified = false;
        const dictionary: Dict = {};
        for (const [key, item] of Object.entries(value as Dict)) {
            let newKey: unknown = key;
            let newValue = item;
            if (field.dictionaryKeyIsDate) newKey = translateDate(key);
            else if (field.dictionaryKeyEnumType) newKey = translateEnum(field.dictionaryKeyEnumType, key);
            if (field.dictionaryValueIsDate) newValue = translateDate(item);
            else if (field.dictionaryValueEnumType) newValue = translateEnum(field.dictionaryValueEnumType, item);
            else if (field.dictionaryValueTypeInfo) newValue = translateObject(newValue, field.dictionaryValueTypeInfo);
            dictionary[String(newKey)] = newValue;
            if (key !== newKey || item !== newValue) modified = true;
        }
        return modified ? dictionary : value;
    }
    if (field.isDate) return translateDate(value);
    if (field.enumType) return translateEnum(field.enumType, value);
    if (field.typeInfo) return translateObject(value, field.typeInfo);
    return value;
}

/** `formatResponse(data, responseTypeMetadata, isCollection)`. */
export function formatResponse<T>(data: unknown, type: ContractType | null, isCollection: boolean): T {
    let result = data;
    if (result) {
        if (isCollection && Array.isArray((result as Dict).value)) result = (result as Dict).value;
        if (type) result = Array.isArray(result) ? translateArray(result, type) : translateObject(result, type);
    }
    return result as T;
}
