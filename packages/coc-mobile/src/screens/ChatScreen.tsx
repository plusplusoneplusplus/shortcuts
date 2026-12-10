import { useRef, useState } from 'react';
import { FlatList, KeyboardAvoidingView, Platform, Text, TextInput, View } from 'react-native';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { ChatTurn } from '../core/chat';
import { useChat } from '../core/hooks';
import { Button, ErrorText, Header, Screen, StatusPill } from '../ui/primitives';

interface Props {
  client: CocClient;
  workspaceId: string;
  processId: string;
  onBack: () => void;
}

export function ChatScreen({ client, workspaceId, processId, onBack }: Props) {
  const chat = useChat(client, workspaceId, processId);
  const [draft, setDraft] = useState('');
  const list = useRef<FlatList<ChatTurn>>(null);
  const title = chat.process?.customTitle || chat.process?.title || chat.process?.promptPreview || 'Chat';

  const send = () => {
    const text = draft;
    setDraft('');
    void chat.send(text);
  };

  return (
    <Screen>
      <Header title={title} onBack={onBack} right={<StatusPill status={chat.streaming ? 'running' : chat.process?.status as string | undefined} />} />
      <ErrorText message={chat.error} />
      <KeyboardAvoidingView className="flex-1" behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <FlatList
          ref={list}
          data={chat.turns}
          keyExtractor={turn => `${turn.role}-${turn.turnIndex}`}
          onContentSizeChange={() => list.current?.scrollToEnd({ animated: false })}
          contentContainerClassName="gap-3 p-4"
          renderItem={({ item }) => <Bubble turn={item} />}
        />
        <View className="flex-row items-end gap-2 border-t border-gray-200 p-3 pb-8 dark:border-gray-700">
          <TextInput
            className="max-h-32 flex-1 rounded-md border border-gray-300 px-3 py-2 text-base text-gray-900 dark:border-gray-600 dark:text-gray-100"
            placeholder="Send a follow-up"
            placeholderTextColor="#9ca3af"
            multiline
            value={draft}
            onChangeText={setDraft}
          />
          <Button label="Send" onPress={send} disabled={!draft.trim()} />
        </View>
      </KeyboardAvoidingView>
    </Screen>
  );
}

function Bubble({ turn }: { turn: ChatTurn }) {
  const mine = turn.role === 'user';
  return (
    <View className={`max-w-[90%] rounded-lg px-3 py-2 ${mine ? 'self-end bg-blue-600' : 'self-start bg-gray-100 dark:bg-gray-800'}`}>
      <Text selectable className={mine ? 'text-white' : 'text-gray-900 dark:text-gray-100'}>
        {turn.content}{turn.streaming ? ' ▍' : ''}
      </Text>
    </View>
  );
}
