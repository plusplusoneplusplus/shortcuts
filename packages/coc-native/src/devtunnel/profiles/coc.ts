import builtInJson from './coc.json';
import { parseDevTunnelProfile } from '../profile';

export const COC_DEVTUNNEL_PROFILE = parseDevTunnelProfile(builtInJson);
