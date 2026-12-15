import { AdminClient, ExplorerClient, NotesClient, ProcessesClient, SchedulesClient, TasksClient, WorkspacesClient } from './domains';
import { HttpTransport, normalizeOptions } from './http';
import { EventsClient } from './realtime';
import type { CocClientOptions, CocRequestOptions, NormalizedCocClientOptions } from './types';

export class CocClient {
  readonly options: NormalizedCocClientOptions;
  readonly admin: AdminClient;
  readonly explorer: ExplorerClient;
  readonly notes: NotesClient;
  readonly processes: ProcessesClient;
  readonly schedules: SchedulesClient;
  readonly tasks: TasksClient;
  readonly workspaces: WorkspacesClient;
  readonly repos: WorkspacesClient;
  readonly events: EventsClient;

  private readonly transport: HttpTransport;

  constructor(options: CocClientOptions = {}) {
    this.options = normalizeOptions(options);
    this.transport = new HttpTransport(this.options);
    this.admin = new AdminClient(this.transport, this.options);
    this.explorer = new ExplorerClient(this.transport);
    this.notes = new NotesClient(this.transport);
    this.processes = new ProcessesClient(this.transport, this.options);
    this.schedules = new SchedulesClient(this.transport);
    this.tasks = new TasksClient(this.transport);
    this.workspaces = new WorkspacesClient(this.transport);
    this.repos = this.workspaces;
    this.events = new EventsClient(this.options);
  }

  request<T = unknown>(path: string, options?: CocRequestOptions): Promise<T> {
    return this.transport.request<T>(path, options);
  }
}
