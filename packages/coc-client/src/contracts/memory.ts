export interface MemoryConfig {
  storageDir: string;
  backend: string;
  maxEntries?: number;
  ttlDays?: number;
  autoInject?: boolean;
  recording?: { enabled: boolean };
}
