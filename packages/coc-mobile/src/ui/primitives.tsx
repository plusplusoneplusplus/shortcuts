import type { ReactNode } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';

/** Small building blocks styled with the same Tailwind classes the dashboard uses. */
export function Screen({ children }: { children: ReactNode }) {
  return <View className="flex-1 bg-white dark:bg-[#1e1e1e]">{children}</View>;
}

export function Header({ title, onBack, right }: { title: string; onBack?: () => void; right?: ReactNode }) {
  return (
    <View className="flex-row items-center gap-3 border-b border-gray-200 px-4 pb-3 pt-14 dark:border-gray-700">
      {onBack ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Back" onPress={onBack} hitSlop={12}>
          <Text className="text-base text-blue-600 dark:text-blue-400">Back</Text>
        </Pressable>
      ) : null}
      <Text className="flex-1 text-lg font-semibold text-gray-900 dark:text-gray-100" numberOfLines={1}>{title}</Text>
      {right}
    </View>
  );
}

export function Button({ label, onPress, disabled }: { label: string; onPress: () => void; disabled?: boolean }) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      disabled={disabled}
      className={`items-center rounded-md px-4 py-3 ${disabled ? 'bg-gray-300 dark:bg-gray-700' : 'bg-blue-600'}`}
    >
      <Text className="font-medium text-white">{label}</Text>
    </Pressable>
  );
}

export function Loading() {
  return <View className="flex-1 items-center justify-center"><ActivityIndicator /></View>;
}

export function ErrorText({ message }: { message: string | undefined }) {
  return message ? <Text className="px-4 py-2 text-sm text-red-600 dark:text-red-400">{message}</Text> : null;
}

const STATUS_CLASSES: Record<string, string> = {
  running: 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200',
  queued: 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200',
  completed: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
  failed: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
};

export function StatusPill({ status }: { status: string | undefined }) {
  const label = status ?? 'unknown';
  return (
    <Text className={`overflow-hidden rounded px-2 py-0.5 text-xs ${STATUS_CLASSES[label] ?? 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300'}`}>
      {label}
    </Text>
  );
}
