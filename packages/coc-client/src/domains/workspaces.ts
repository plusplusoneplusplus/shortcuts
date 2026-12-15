/**
 * What is left of the workspace REST client: nothing but the domain slot.
 * The registry itself (list, register, update, delete, discover, active
 * report) is on ProjectService and folder browsing is FileService on a
 * server root; compat facades layer their methods on this object.
 */
export class WorkspacesClient {
  // Kept so `client.workspaces` / `client.repos` stay a stable object that
  // compat facades can extend.
}
