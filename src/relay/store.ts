import {
  FOLDER_MIME_TYPE,
  type DriveFileMetadata,
  type DriveServiceInterface,
} from "../drive/service.js";

/** The Drive operations the relay needs; tests implement this directly. */
export interface RelayStore {
  ensureFolder(name: string, parentId?: string): Promise<string>;
  list(folderId: string): Promise<DriveFileMetadata[]>;
  find(folderId: string, name: string): Promise<DriveFileMetadata | undefined>;
  download(fileId: string, destinationPath: string): Promise<void>;
  readText(fileId: string): Promise<string>;
  putText(folderId: string, name: string, content: string, mimeType?: string): Promise<string>;
  putFile(folderId: string, localPath: string, name: string, mimeType: string): Promise<string>;
  move(fileId: string, toFolderId: string): Promise<void>;
}

export class DriveRelayStore implements RelayStore {
  private readonly folderIds = new Map<string, string>();
  private readonly folderTasks = new Map<string, Promise<string>>();
  private readonly fileLocks = new Map<string, Promise<unknown>>();

  constructor(private readonly drive: DriveServiceInterface) {}

  /**
   * Drive allows duplicate names, so find-then-create must be serialised:
   * two concurrent callers (watch cycle + an MCP listing) would otherwise
   * each create one "inbox" and then disagree about its id.
   */
  async ensureFolder(name: string, parentId: string = "root"): Promise<string> {
    const key = `${parentId}\u0000${name}`;
    const cached = this.folderIds.get(key);
    if (cached) return cached;
    const pending = this.folderTasks.get(key);
    if (pending) return pending;

    const task = (async () => {
      const existing = await this.find(parentId, name);
      if (existing && existing.mimeType === FOLDER_MIME_TYPE) {
        this.folderIds.set(key, existing.id);
        return existing.id;
      }
      const created = await this.drive.createFolder(name, parentId);
      this.folderIds.set(key, created.id);
      return created.id;
    })();
    this.folderTasks.set(key, task);
    try {
      return await task;
    } finally {
      this.folderTasks.delete(key);
    }
  }

  private async withFileLock<T>(folderId: string, name: string, fn: () => Promise<T>): Promise<T> {
    const key = `${folderId}\u0000${name}`;
    const previous = this.fileLocks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    this.fileLocks.set(key, next);
    try {
      return await next;
    } finally {
      if (this.fileLocks.get(key) === next) this.fileLocks.delete(key);
    }
  }

  async list(folderId: string): Promise<DriveFileMetadata[]> {
    const out: DriveFileMetadata[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const result = await this.drive.listFolder(folderId, 100, pageToken);
      out.push(...result.files);
      if (!result.nextPageToken) break;
      pageToken = result.nextPageToken;
    }
    return out;
  }

  async find(folderId: string, name: string): Promise<DriveFileMetadata | undefined> {
    return (await this.list(folderId)).find((file) => file.name === name);
  }

  async download(fileId: string, destinationPath: string): Promise<void> {
    await this.drive.downloadToLocal(fileId, destinationPath);
  }

  async readText(fileId: string): Promise<string> {
    const file = await this.drive.readFileContent(fileId);
    return file.encoding === "utf8" ? file.content : Buffer.from(file.content, "base64").toString("utf8");
  }

  async putText(
    folderId: string,
    name: string,
    content: string,
    mimeType: string = "text/plain"
  ): Promise<string> {
    return this.withFileLock(folderId, name, async () => {
      const existing = await this.find(folderId, name);
      if (existing) {
        const updated = await this.drive.updateFileContent({ fileId: existing.id, content, mimeType });
        return updated.id;
      }
      const created = await this.drive.createFile({ name, parentId: folderId, content, mimeType });
      return created.id;
    });
  }

  async putFile(
    folderId: string,
    localPath: string,
    name: string,
    mimeType: string
  ): Promise<string> {
    return this.withFileLock(folderId, name, async () => {
      const existing = await this.find(folderId, name);
      if (existing) {
        const updated = await this.drive.updateFileContent({
          fileId: existing.id,
          localFilePath: localPath,
          mimeType,
        });
        return updated.id;
      }
      const created = await this.drive.createFile({
        name,
        parentId: folderId,
        localFilePath: localPath,
        mimeType,
      });
      return created.id;
    });
  }

  async move(fileId: string, toFolderId: string): Promise<void> {
    await this.drive.updateFileMetadata({ fileId, moveToFolderId: toFolderId });
  }
}
