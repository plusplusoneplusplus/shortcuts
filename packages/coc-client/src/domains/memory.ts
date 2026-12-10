import type { MemoryConfig } from '../contracts';
import type { RequestAdapter } from '../types';

export class MemoryClient {
  constructor(private readonly transport: RequestAdapter) {}

  getConfig(): Promise<MemoryConfig> {
    return this.transport.request<MemoryConfig>('/memory/config');
  }

  replaceConfig(config: MemoryConfig): Promise<MemoryConfig> {
    return this.transport.request<MemoryConfig>('/memory/config', { method: 'PUT', body: { ...config } });
  }
}
