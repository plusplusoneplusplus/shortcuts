/**
 * This server's machine name for run locations when the caller has no
 * configured server name: its short host name, as the dashboard shows
 * "Runs on this computer (name)".
 */

import * as os from 'os';
import { shortenHostname } from '@plusplusoneplusplus/coc-native';

export function serverMachineName(): string {
    return shortenHostname(os.hostname());
}
