import {
  FOLDER_MIME_TYPE,
  type DriveChangesPage,
  type DriveFileMetadata,
  type DriveServiceInterface,
} from "../drive/service.js";

/**
 * Everything the collab watcher needs from Drive. Kept narrow so tests can
 * drive the watcher with an in-memory fake instead of the Drive API.
 */
export interface CollabStore {
  /** Resolve a folder by exact name anywhere in My Drive (used once, then cached). */
  findFolderByName(name: string): Promise<DriveFileMetadata | undefined>;
  listChildren(folderId: string): Promise<DriveFileMetadata[]>;
  getFileMetadata(fileId: string): Promise<DriveFileMetadata>;
  readJson<T>(fileId: string): Promise<T>;
  writeJson(fileId: string, value: unknown): Promise<void>;
  /** Drive "changes" feed, the cheap incremental alternative to scanning. */
  getStartPageToken(): Promise<string>;
  listChanges(pageToken: string): Promise<DriveChangesPage>;
}

export class DriveCollabStore implements CollabStore {
  constructor(private readonly drive: DriveServiceInterface) {}

  async findFolderByName(name: string): Promise<DriveFileMetadata | undefined> {
    const result = await this.drive.searchFiles({
      query: name,
      mimeType: FOLDER_MIME_TYPE,
      pageSize: 20,
    });
    return result.files.find(
      (file) => file.name === name && file.mimeType === FOLDER_MIME_TYPE && !file.trashed
    );
  }

  async listChildren(folderId: string): Promise<DriveFileMetadata[]> {
    const files: DriveFileMetadata[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const result = await this.drive.listFolder(folderId, 100, pageToken);
      files.push(...result.files);
      pageToken = result.nextPageToken;
      if (!pageToken) break;
    }
    return files;
  }

  getFileMetadata(fileId: string): Promise<DriveFileMetadata> {
    return this.drive.getFileMetadata(fileId);
  }

  async readJson<T>(fileId: string): Promise<T> {
    const file = await this.drive.readFileContent(fileId);
    return JSON.parse(file.content) as T;
  }

  async writeJson(fileId: string, value: unknown): Promise<void> {
    await this.drive.updateFileContent({
      fileId,
      mimeType: "application/json",
      content: `${JSON.stringify(value, null, 2)}\n`,
    });
  }

  getStartPageToken(): Promise<string> {
    return this.drive.getChangesStartPageToken();
  }

  listChanges(pageToken: string): Promise<DriveChangesPage> {
    return this.drive.listChanges(pageToken);
  }
}
