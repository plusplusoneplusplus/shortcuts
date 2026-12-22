import { cloneElement, Fragment, type ReactElement, type ReactNode } from 'react';
import { lookupMessage, tr, type MessageKey } from './index';

export interface TrProps {
    k: MessageKey;
    vars?: Record<string, ReactNode>;
    /** The element for each `<name>…</name>` in the message. */
    tags?: Record<string, ReactElement>;
}

/** A message with elements inside it: `Click <b>Run</b> to start {{name}}`. */
export function Tr({ k, vars = {}, tags = {} }: TrProps) {
    return <>{render(lookupMessage(k, vars.count) ?? k, vars, tags)}</>;
}

/** The message as plain text, for searching. Leaves out values that are elements. */
export function messageText({ k, vars = {} }: TrProps): string {
    const texts = Object.entries(vars).map(([name, value]) => [name, typeof value === 'object' ? '' : String(value ?? '')]);
    return tr(k, Object.fromEntries(texts)).replace(/<\/?\w+>/g, '');
}

function render(message: string, vars: Record<string, ReactNode>, tags: Record<string, ReactElement>): ReactNode[] {
    const nodes: ReactNode[] = [];
    let end = 0;
    for (const match of message.matchAll(/\{\{(\w+)\}\}|<(\w+)>([\s\S]*?)<\/\2>/g)) {
        const [whole, name, tag, inner] = match;
        if (tag ? !tags[tag] : !(name in vars)) continue;
        if (match.index > end) nodes.push(message.slice(end, match.index));
        nodes.push(tag
            ? cloneElement(tags[tag], { key: nodes.length }, ...render(inner, vars, tags))
            : <Fragment key={nodes.length}>{vars[name]}</Fragment>);
        end = match.index + whole.length;
    }
    if (end < message.length) nodes.push(message.slice(end));
    return nodes;
}
