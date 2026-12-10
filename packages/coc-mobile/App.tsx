import './global.css';
import { useEffect, useMemo, useState } from 'react';
import { StatusBar } from 'expo-status-bar';
import type { WorkspaceInfo } from '@plusplusoneplusplus/coc-client';
import { createCocClient } from './src/core/client';
import type { ServerConnection } from './src/core/connection';
import { realtimeRuntime } from './src/platform/runtime';
import { loadConnection, saveConnection } from './src/platform/storage';
import { ChatScreen } from './src/screens/ChatScreen';
import { ConnectScreen } from './src/screens/ConnectScreen';
import { WorkspaceScreen } from './src/screens/WorkspaceScreen';
import { WorkspacesScreen } from './src/screens/WorkspacesScreen';
import { Loading, Screen } from './src/ui/primitives';

type Route =
  | { name: 'workspaces' }
  | { name: 'workspace'; workspace: WorkspaceInfo }
  | { name: 'chat'; workspace: WorkspaceInfo; processId: string };

export default function App() {
  const [ready, setReady] = useState(false);
  const [connection, setConnection] = useState<ServerConnection>();
  const [route, setRoute] = useState<Route>({ name: 'workspaces' });
  const client = useMemo(() => (connection ? createCocClient(connection, realtimeRuntime) : undefined), [connection]);

  useEffect(() => {
    loadConnection().then(setConnection, () => undefined).finally(() => setReady(true));
  }, []);

  const connect = async (next: ServerConnection) => {
    // Fail fast on a wrong URL or token before leaving the connect screen.
    await createCocClient(next, realtimeRuntime).workspaces.list();
    await saveConnection(next);
    setRoute({ name: 'workspaces' });
    setConnection(next);
  };

  const disconnect = () => {
    void saveConnection(undefined);
    setConnection(undefined);
  };

  let screen: React.ReactNode;
  if (!ready) screen = <Screen><Loading /></Screen>;
  else if (!client || !connection) screen = <ConnectScreen initial={connection} onConnect={connect} />;
  else if (route.name === 'workspaces') {
    screen = (
      <WorkspacesScreen
        client={client}
        serverLabel={new URL(connection.baseUrl).host}
        onOpen={workspace => setRoute({ name: 'workspace', workspace })}
        onDisconnect={disconnect}
      />
    );
  } else if (route.name === 'workspace') {
    screen = (
      <WorkspaceScreen
        client={client}
        workspace={route.workspace}
        onBack={() => setRoute({ name: 'workspaces' })}
        onOpenChat={processId => setRoute({ name: 'chat', workspace: route.workspace, processId })}
      />
    );
  } else {
    screen = (
      <ChatScreen
        client={client}
        workspaceId={route.workspace.id}
        processId={route.processId}
        onBack={() => setRoute({ name: 'workspace', workspace: route.workspace })}
      />
    );
  }

  return (
    <>
      <StatusBar style="auto" />
      {screen}
    </>
  );
}
