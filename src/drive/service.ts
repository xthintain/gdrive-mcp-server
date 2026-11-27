import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { google, type Auth, type drive_v3 } from "googleapis";

export const FOLDER_MIME_TYPE = "application/vnd.google-apps.folder";

export const DEFAULT_EXPORT_MIME_TYPES: Record<string, string> = {
  "application/vnd.google-apps.document": "text/markdown",
  "application/vnd.google-apps.spreadsheet": "text/csv",
  "application/vnd.google-apps.presentation": "text/plain",
  "application/vnd.google-apps.drawing": "image/svg+xml",
  "application/vnd.google-apps.script": "application/vnd.google-apps.script+json",
};

const FILE_METADATA_FIELDS =
  "id, name, mimeType, size, description, starred, trashed, parents, webViewLink, iconLink, createdTime, modifiedTime, owners(displayName,emailAddress), lastModifyingUser(displayName,emailAddress)";

export interface DriveFileMetadata {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  description?: string;
  starred?: boolean;
  trashed?: boolean;
  parents?: string[];
  webViewLink?: string;
  createdTime?: string;
  modifiedTime?: string;
  owners?: Array<{ displayName?: string; emailAddress?: string }>;
  lastModifyingUser?: { displayName?: string; emailAddress?: string };
}

export interface DriveFileListResult {
  files: DriveFileMetadata[];
  nextPageToken?: string;
}

export interface DriveFileContent {
  fileId: string;
  name: string;
  originalMimeType: string;
  returnedMimeType: string;
  encoding: "utf8" | "base64";
  content: string;
  byteLength: number;
  exported: boolean;
}

export interface DrivePermission {
  id: string;
  type: string;
  role: string;
  emailAddress?: string;
  domain?: string;
  displayName?: string;
}

export interface SearchFilesOptions {
  query?: string;
  rawQuery?: string;
  mimeType?: string;
  folderId?: string;
  includeTrashed?: boolean;
  pageSize?: number;
  pageToken?: string;
  orderBy?: string;
}

export interface CreateFileOptions {
  name: string;
  mimeType?: string;
  parentId?: string;
  description?: string;
  content?: string;
  base64Content?: string;
  localFilePath?: string;
  convertToGoogleMimeType?: string;
}

export interface UpdateFileContentOptions {
  fileId: string;
  mimeType?: string;
  content?: string;
  base64Content?: string;
  localFilePath?: string;
}

export interface UpdateFileMetadataOptions {
  fileId: string;
  name?: string;
  description?: string;
  starred?: boolean;
  moveToFolderId?: string;
  addParents?: string[];
  removeParents?: string[];
}

export interface ShareFileOptions {
  fileId: string;
  type: "user" | "group" | "domain" | "anyone";
  role: "reader" | "commenter" | "writer";
  emailAddress?: string;
  domain?: string;
  sendNotificationEmail?: boolean;
}

export interface DriveServiceInterface {
  searchFiles(options: SearchFilesOptions): Promise<DriveFileListResult>;
  listFolder(folderId?: string, pageSize?: number, pageToken?: string): Promise<DriveFileListResult>;
  getFileMetadata(fileId: string): Promise<DriveFileMetadata>;
  readFileContent(fileId: string, exportMimeType?: string): Promise<DriveFileContent>;
  downloadToLocal(
    fileId: string,
    destinationPath: string,
    exportMimeType?: string
  ): Promise<{ savedPath: string; byteLength: number; mimeType: string }>;
  createFolder(name: string, parentId?: string, description?: string): Promise<DriveFileMetadata>;
  createFile(options: CreateFileOptions): Promise<DriveFileMetadata>;
  updateFileContent(options: UpdateFileContentOptions): Promise<DriveFileMetadata>;
  updateFileMetadata(options: UpdateFileMetadataOptions): Promise<DriveFileMetadata>;
  copyFile(fileId: string, newName?: string, parentId?: string): Promise<DriveFileMetadata>;
  setTrashed(fileId: string, trashed: boolean): Promise<DriveFileMetadata>;
  deleteFilePermanently(fileId: string): Promise<{ fileId: string; deleted: true }>;
  listPermissions(fileId: string): Promise<DrivePermission[]>;
  shareFile(options: ShareFileOptions): Promise<DrivePermission>;
  revokePermission(fileId: string, permissionId: string): Promise<{ fileId: string; permissionId: string; revoked: true }>;
}

function escapeQueryValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function isTextMimeType(mimeType: string): boolean {
  if (mimeType.startsWith("text/")) {
    return true;
  }
  const textApplicationTypes = [
    "application/json",
    "application/xml",
    "application/javascript",
    "application/typescript",
    "application/x-yaml",
    "application/yaml",
    "application/csv",
    "application/sql",
    "application/x-sh",
    "image/svg+xml",
  ];
  return (
    textApplicationTypes.includes(mimeType) ||
    mimeType.endsWith("+json") ||
    mimeType.endsWith("+xml")
  );
}

function mapFileMetadata(file: drive_v3.Schema$File): DriveFileMetadata {
  return {
    id: file.id ?? "",
    name: file.name ?? "",
    mimeType: file.mimeType ?? "application/octet-stream",
    size: file.size ?? undefined,
    description: file.description ?? undefined,
    starred: file.starred ?? undefined,
    trashed: file.trashed ?? undefined,
    parents: file.parents ?? undefined,
    webViewLink: file.webViewLink ?? undefined,
    createdTime: file.createdTime ?? undefined,
    modifiedTime: file.modifiedTime ?? undefined,
    owners: file.owners?.map((o) => ({
      displayName: o.displayName ?? undefined,
      emailAddress: o.emailAddress ?? undefined,
    })),
    lastModifyingUser: file.lastModifyingUser
      ? {
          displayName: file.lastModifyingUser.displayName ?? undefined,
          emailAddress: file.lastModifyingUser.emailAddress ?? undefined,
        }
      : undefined,
  };
}

function buildMediaBody(options: {
  content?: string;
  base64Content?: string;
  localFilePath?: string;
  mimeType?: string;
}): { mimeType: string; body: Readable } | undefined {
  const mimeType = options.mimeType ?? "text/plain";

  if (options.localFilePath) {
    const resolved = path.resolve(options.localFilePath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Local file not found: "${resolved}"`);
    }
    return {
      mimeType,
      body: fs.createReadStream(resolved),
    };
  }

  if (options.base64Content !== undefined) {
    const buffer = Buffer.from(options.base64Content, "base64");
    return {
      mimeType,
      body: Readable.from(buffer),
    };
  }

  if (options.content !== undefined) {
    return {
      mimeType,
      body: Readable.from(Buffer.from(options.content, "utf8")),
    };
  }

  return undefined;
}

export class GoogleDriveService implements DriveServiceInterface {
  private readonly drive: drive_v3.Drive;
  private readonly maxReadBytes: number;

  constructor(authClient: Auth.OAuth2Client, maxReadBytes: number = 10 * 1024 * 1024) {
    this.drive = google.drive({ version: "v3", auth: authClient });
    this.maxReadBytes = maxReadBytes;
  }

  async searchFiles(options: SearchFilesOptions): Promise<DriveFileListResult> {
    const clauses: string[] = [];

    if (!options.includeTrashed) {
      clauses.push("trashed = false");
    }
    if (options.folderId) {
      clauses.push(`'${escapeQueryValue(options.folderId)}' in parents`);
    }
    if (options.mimeType) {
      clauses.push(`mimeType = '${escapeQueryValue(options.mimeType)}'`);
    }
    if (options.query) {
      const escaped = escapeQueryValue(options.query);
      clauses.push(`(name contains '${escaped}' or fullText contains '${escaped}')`);
    }
    if (options.rawQuery) {
      clauses.push(`(${options.rawQuery})`);
    }

    const res = await this.drive.files.list({
      q: clauses.length > 0 ? clauses.join(" and ") : undefined,
      pageSize: Math.min(Math.max(options.pageSize ?? 25, 1), 100),
      pageToken: options.pageToken,
      orderBy: options.orderBy ?? "modifiedTime desc",
      fields: `nextPageToken, files(${FILE_METADATA_FIELDS})`,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });

    return {
      files: (res.data.files ?? []).map(mapFileMetadata),
      nextPageToken: res.data.nextPageToken ?? undefined,
    };
  }

  async listFolder(
    folderId: string = "root",
    pageSize: number = 50,
    pageToken?: string
  ): Promise<DriveFileListResult> {
    return this.searchFiles({
      folderId,
      pageSize,
      pageToken,
      orderBy: "folder, name",
    });
  }

  async getFileMetadata(fileId: string): Promise<DriveFileMetadata> {
    const res = await this.drive.files.get({
      fileId,
      fields: FILE_METADATA_FIELDS,
      supportsAllDrives: true,
    });
    return mapFileMetadata(res.data);
  }

  async readFileContent(fileId: string, exportMimeType?: string): Promise<DriveFileContent> {
    const meta = await this.getFileMetadata(fileId);

    if (meta.mimeType === FOLDER_MIME_TYPE) {
      throw new Error(
        `File "${meta.name}" (${fileId}) is a folder. Use gdrive_list_folder instead.`
      );
    }

    const isGoogleWorkspaceFile = meta.mimeType.startsWith("application/vnd.google-apps.");

    if (isGoogleWorkspaceFile) {
      const targetMime =
        exportMimeType ?? DEFAULT_EXPORT_MIME_TYPES[meta.mimeType] ?? "text/plain";

      let buffer: Buffer;
      let resolvedMime = targetMime;

      try {
        const res = await this.drive.files.export(
          { fileId, mimeType: targetMime },
          { responseType: "arraybuffer" }
        );
        buffer = Buffer.from(res.data as ArrayBuffer);
      } catch (err) {
        // Fallback from text/markdown to text/plain for Google Docs if needed
        if (targetMime === "text/markdown" && !exportMimeType) {
          resolvedMime = "text/plain";
          const res = await this.drive.files.export(
            { fileId, mimeType: resolvedMime },
            { responseType: "arraybuffer" }
          );
          buffer = Buffer.from(res.data as ArrayBuffer);
        } else {
          throw err;
        }
      }

      if (buffer.byteLength > this.maxReadBytes) {
        throw new Error(
          `Exported file size (${buffer.byteLength} bytes) exceeds maxReadBytes (${this.maxReadBytes}). ` +
            `Use gdrive_download_file to save it to disk instead.`
        );
      }

      const encoding = isTextMimeType(resolvedMime) ? "utf8" : "base64";
      return {
        fileId: meta.id,
        name: meta.name,
        originalMimeType: meta.mimeType,
        returnedMimeType: resolvedMime,
        encoding,
        content: buffer.toString(encoding),
        byteLength: buffer.byteLength,
        exported: true,
      };
    }

    if (meta.size && Number(meta.size) > this.maxReadBytes) {
      throw new Error(
        `File "${meta.name}" is ${meta.size} bytes, exceeding the inline read limit of ${this.maxReadBytes} bytes. ` +
          `Use gdrive_download_file to save it locally.`
      );
    }

    const res = await this.drive.files.get(
      { fileId, alt: "media", supportsAllDrives: true },
      { responseType: "arraybuffer" }
    );
    const buffer = Buffer.from(res.data as ArrayBuffer);

    if (buffer.byteLength > this.maxReadBytes) {
      throw new Error(
        `Downloaded file size (${buffer.byteLength} bytes) exceeds maxReadBytes (${this.maxReadBytes}). ` +
          `Use gdrive_download_file to save it locally.`
      );
    }

    const encoding = isTextMimeType(meta.mimeType) ? "utf8" : "base64";
    return {
      fileId: meta.id,
      name: meta.name,
      originalMimeType: meta.mimeType,
      returnedMimeType: meta.mimeType,
      encoding,
      content: buffer.toString(encoding),
      byteLength: buffer.byteLength,
      exported: false,
    };
  }

  async downloadToLocal(
    fileId: string,
    destinationPath: string,
    exportMimeType?: string
  ): Promise<{ savedPath: string; byteLength: number; mimeType: string }> {
    const meta = await this.getFileMetadata(fileId);
    if (meta.mimeType === FOLDER_MIME_TYPE) {
      throw new Error(`Cannot download folder "${meta.name}" (${fileId}) as a file.`);
    }

    const resolvedDest = path.resolve(destinationPath);
    const parentDir = path.dirname(resolvedDest);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    const isWorkspace = meta.mimeType.startsWith("application/vnd.google-apps.");
    const targetMime = isWorkspace
      ? exportMimeType ?? DEFAULT_EXPORT_MIME_TYPES[meta.mimeType] ?? "application/pdf"
      : meta.mimeType;

    const response = isWorkspace
      ? await this.drive.files.export(
          { fileId, mimeType: targetMime },
          { responseType: "stream" }
        )
      : await this.drive.files.get(
          { fileId, alt: "media", supportsAllDrives: true },
          { responseType: "stream" }
        );

    const stream = response.data as Readable;
    await new Promise<void>((resolve, reject) => {
      const writeStream = fs.createWriteStream(resolvedDest);
      stream.on("error", reject);
      writeStream.on("error", reject);
      writeStream.on("finish", resolve);
      stream.pipe(writeStream);
    });

    const stat = fs.statSync(resolvedDest);
    return {
      savedPath: resolvedDest,
      byteLength: stat.size,
      mimeType: targetMime,
    };
  }

  async createFolder(
    name: string,
    parentId?: string,
    description?: string
  ): Promise<DriveFileMetadata> {
    const res = await this.drive.files.create({
      requestBody: {
        name,
        mimeType: FOLDER_MIME_TYPE,
        parents: parentId ? [parentId] : undefined,
        description,
      },
      fields: FILE_METADATA_FIELDS,
      supportsAllDrives: true,
    });
    return mapFileMetadata(res.data);
  }

  async createFile(options: CreateFileOptions): Promise<DriveFileMetadata> {
    const media = buildMediaBody(options);
    const requestBody: drive_v3.Schema$File = {
      name: options.name,
      parents: options.parentId ? [options.parentId] : undefined,
      description: options.description,
      mimeType: options.convertToGoogleMimeType ?? options.mimeType,
    };

    const res = await this.drive.files.create({
      requestBody,
      media,
      fields: FILE_METADATA_FIELDS,
      supportsAllDrives: true,
    });
    return mapFileMetadata(res.data);
  }

  async updateFileContent(options: UpdateFileContentOptions): Promise<DriveFileMetadata> {
    const media = buildMediaBody(options);
    if (!media) {
      throw new Error("One of content, base64Content, or localFilePath must be provided.");
    }

    const res = await this.drive.files.update({
      fileId: options.fileId,
      media,
      fields: FILE_METADATA_FIELDS,
      supportsAllDrives: true,
    });
    return mapFileMetadata(res.data);
  }

  async updateFileMetadata(options: UpdateFileMetadataOptions): Promise<DriveFileMetadata> {
    let addParents = options.addParents;
    let removeParents = options.removeParents;

    if (options.moveToFolderId) {
      const current = await this.getFileMetadata(options.fileId);
      addParents = [options.moveToFolderId];
      removeParents = current.parents ?? [];
    }

    const requestBody: drive_v3.Schema$File = {};
    if (options.name !== undefined) requestBody.name = options.name;
    if (options.description !== undefined) requestBody.description = options.description;
    if (options.starred !== undefined) requestBody.starred = options.starred;

    const res = await this.drive.files.update({
      fileId: options.fileId,
      requestBody,
      addParents: addParents?.length ? addParents.join(",") : undefined,
      removeParents: removeParents?.length ? removeParents.join(",") : undefined,
      fields: FILE_METADATA_FIELDS,
      supportsAllDrives: true,
    });
    return mapFileMetadata(res.data);
  }

  async copyFile(
    fileId: string,
    newName?: string,
    parentId?: string
  ): Promise<DriveFileMetadata> {
    const res = await this.drive.files.copy({
      fileId,
      requestBody: {
        name: newName,
        parents: parentId ? [parentId] : undefined,
      },
      fields: FILE_METADATA_FIELDS,
      supportsAllDrives: true,
    });
    return mapFileMetadata(res.data);
  }

  async setTrashed(fileId: string, trashed: boolean): Promise<DriveFileMetadata> {
    const res = await this.drive.files.update({
      fileId,
      requestBody: { trashed },
      fields: FILE_METADATA_FIELDS,
      supportsAllDrives: true,
    });
    return mapFileMetadata(res.data);
  }

  async deleteFilePermanently(fileId: string): Promise<{ fileId: string; deleted: true }> {
    await this.drive.files.delete({
      fileId,
      supportsAllDrives: true,
    });
    return { fileId, deleted: true };
  }

  async listPermissions(fileId: string): Promise<DrivePermission[]> {
    const res = await this.drive.permissions.list({
      fileId,
      fields: "permissions(id, type, role, emailAddress, domain, displayName)",
      supportsAllDrives: true,
    });
    return (res.data.permissions ?? []).map((p) => ({
      id: p.id ?? "",
      type: p.type ?? "",
      role: p.role ?? "",
      emailAddress: p.emailAddress ?? undefined,
      domain: p.domain ?? undefined,
      displayName: p.displayName ?? undefined,
    }));
  }

  async shareFile(options: ShareFileOptions): Promise<DrivePermission> {
    const res = await this.drive.permissions.create({
      fileId: options.fileId,
      sendNotificationEmail: options.sendNotificationEmail ?? false,
      requestBody: {
        type: options.type,
        role: options.role,
        emailAddress: options.emailAddress,
        domain: options.domain,
      },
      fields: "id, type, role, emailAddress, domain, displayName",
      supportsAllDrives: true,
    });
    const p = res.data;
    return {
      id: p.id ?? "",
      type: p.type ?? options.type,
      role: p.role ?? options.role,
      emailAddress: p.emailAddress ?? options.emailAddress,
      domain: p.domain ?? options.domain,
      displayName: p.displayName ?? undefined,
    };
  }

  async revokePermission(
    fileId: string,
    permissionId: string
  ): Promise<{ fileId: string; permissionId: string; revoked: true }> {
    await this.drive.permissions.delete({
      fileId,
      permissionId,
      supportsAllDrives: true,
    });
    return { fileId, permissionId, revoked: true };
  }
}
