/**
 * Every switch that gives a part of the server to coc-server, as the
 * environment spells it. Read from the code that defines the switches, so a new
 * one is tested with everything else on from its first day.
 */
import * as fs from 'fs';
import * as path from 'path';
import { STORE_IDS } from '@plusplusoneplusplus/coc-native';

const RUST = path.resolve(__dirname, '../../../coc-native/rust');

/** The Connect services coc-server has handlers for, e.g. `CHAT_SERVICE`. */
function servedServices(): string[] {
    const dir = path.join(RUST, 'server/src/services');
    return fs.readdirSync(dir).filter(file => file.endsWith('.rs'))
        .map(file => /pub const SERVICE: &str = "(\w+)Service"/.exec(fs.readFileSync(path.join(dir, file), 'utf-8'))?.[1])
        .filter((name): name is string => name !== undefined)
        .map(name => `${name.replace(/(?<!^)(?=[A-Z])/g, '_').toUpperCase()}_SERVICE`);
}

/** The providers whose turns have a switch, e.g. `CODEX`. */
function turnProviders(): string[] {
    const source = fs.readFileSync(path.join(RUST, 'base/src/turn_owner.rs'), 'utf-8');
    return [...source.matchAll(/TurnProvider::\w+ => "(\w+)"/g)].map(match => match[1].toUpperCase());
}

/** All stores and services at coc-server, and with `turns` the chat turns of every provider too. */
export function everythingInRust(turns = true): Record<string, string> {
    return Object.fromEntries([
        ...STORE_IDS.map(id => `COC_STORE_OWNER_${id.toUpperCase()}`),
        ...servedServices().map(service => `COC_SERVICE_OWNER_${service}`),
        ...(turns ? turnProviders().map(provider => `COC_TURN_OWNER_${provider}`) : []),
    ].map(name => [name, 'server']));
}
