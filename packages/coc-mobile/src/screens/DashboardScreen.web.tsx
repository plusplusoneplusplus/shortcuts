import { useEffect } from 'react';

/** Expo web has no WebView: just go to the dashboard itself. */
export function DashboardScreen({ serverUrl }: { serverUrl: string; onSwitchServer: () => void }) {
  useEffect(() => { window.location.assign(serverUrl); }, [serverUrl]);
  return null;
}
