import { Pressable, RefreshControl, ScrollView, Text, View } from 'react-native';
import type { AIProcess, CocClient, QueueTaskSummary, WorkspaceInfo } from '@plusplusoneplusplus/coc-client';
import { useLiveWorkspace } from '../core/hooks';
import { ErrorText, Header, Screen, StatusPill } from '../ui/primitives';

interface Props {
  client: CocClient;
  workspace: WorkspaceInfo;
  onBack: () => void;
  onOpenChat: (processId: string) => void;
}

export function WorkspaceScreen({ client, workspace, onBack, onOpenChat }: Props) {
  const live = useLiveWorkspace(client, workspace.id);
  const running = live.queue?.running ?? [];
  const queued = (live.queue?.queued ?? []).filter((t): t is QueueTaskSummary => 'status' in t || 'type' in t);

  return (
    <Screen>
      <Header
        title={workspace.alias || workspace.name}
        onBack={onBack}
        right={<Text className={`text-xs ${live.status === 'open' ? 'text-green-600' : 'text-gray-500'}`}>{live.status === 'open' ? '● live' : live.status ?? ''}</Text>}
      />
      <ErrorText message={live.error} />
      <ScrollView refreshControl={<RefreshControl refreshing={false} onRefresh={live.reload} />}>
        <Section title={`Running (${running.length})`}>
          {running.map(task => <TaskRow key={task.id} task={task} onPress={onOpenChat} />)}
        </Section>
        <Section title={`Queued (${queued.length})`}>
          {queued.map(task => <TaskRow key={task.id} task={task} onPress={onOpenChat} />)}
        </Section>
        <Section title="Recent chats">
          {live.processes.map(process => <ProcessRow key={process.id} process={process} onPress={onOpenChat} />)}
        </Section>
      </ScrollView>
    </Screen>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <View className="mt-4">
      <Text className="px-4 pb-1 text-xs font-semibold uppercase text-gray-500">{title}</Text>
      {children}
    </View>
  );
}

function TaskRow({ task, onPress }: { task: QueueTaskSummary; onPress: (processId: string) => void }) {
  const processId = task.processId;
  return (
    <Pressable
      disabled={!processId}
      onPress={() => processId && onPress(processId)}
      className="flex-row items-center gap-2 border-b border-gray-100 px-4 py-3 dark:border-gray-800"
    >
      <Text className="flex-1 text-gray-900 dark:text-gray-100" numberOfLines={1}>{task.displayName || task.type || task.id}</Text>
      <StatusPill status={task.status} />
    </Pressable>
  );
}

function ProcessRow({ process, onPress }: { process: AIProcess; onPress: (processId: string) => void }) {
  return (
    <Pressable onPress={() => onPress(process.id)} className="border-b border-gray-100 px-4 py-3 dark:border-gray-800">
      <View className="flex-row items-center gap-2">
        <Text className="flex-1 font-medium text-gray-900 dark:text-gray-100" numberOfLines={1}>
          {process.customTitle || process.title || process.promptPreview}
        </Text>
        <StatusPill status={String(process.status)} />
      </View>
      {process.lastMessagePreview ? (
        <Text className="mt-1 text-xs text-gray-500" numberOfLines={2}>{process.lastMessagePreview}</Text>
      ) : null}
    </Pressable>
  );
}
