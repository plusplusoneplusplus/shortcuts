import { FlatList, Pressable, RefreshControl, Text } from 'react-native';
import type { CocClient, WorkspaceInfo } from '@plusplusoneplusplus/coc-client';
import { useWorkspaces } from '../core/hooks';
import { ErrorText, Header, Loading, Screen } from '../ui/primitives';

interface Props {
  client: CocClient;
  serverLabel: string;
  onOpen: (workspace: WorkspaceInfo) => void;
  onDisconnect: () => void;
}

export function WorkspacesScreen({ client, serverLabel, onOpen, onDisconnect }: Props) {
  const { data, error, loading, reload } = useWorkspaces(client);

  return (
    <Screen>
      <Header
        title={serverLabel}
        right={<Text className="text-blue-600 dark:text-blue-400" onPress={onDisconnect}>Disconnect</Text>}
      />
      <ErrorText message={error} />
      {loading && !data ? <Loading /> : (
        <FlatList
          data={data ?? []}
          keyExtractor={ws => ws.id}
          refreshControl={<RefreshControl refreshing={loading} onRefresh={reload} />}
          ListEmptyComponent={<Text className="p-4 text-gray-500">No workspaces on this server.</Text>}
          renderItem={({ item }) => (
            <Pressable onPress={() => onOpen(item)} className="border-b border-gray-100 px-4 py-3 dark:border-gray-800">
              <Text className="text-base font-medium text-gray-900 dark:text-gray-100">{item.alias || item.name}</Text>
              <Text className="text-xs text-gray-500" numberOfLines={1}>{item.rootPath}</Text>
            </Pressable>
          )}
        />
      )}
    </Screen>
  );
}
