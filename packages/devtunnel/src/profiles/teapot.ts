import raw from './teapot.json';
import { parseDevTunnelProfile } from '../profile';

export const TEAPOT_DEVTUNNEL_PROFILE = parseDevTunnelProfile(raw);
