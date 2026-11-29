import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CollabServiceInterface } from "../src/collab/watcher.js";
import type {
  CollabChangeEvent,
  CollabPendingOptions,
  CollabProjectView,
  CollabWaitOptions,
  CollabWatchStatus,
} from "../src/collab/types.js";
import type {
  CreateFileOptions,
  DriveChangesPage,
  DriveFileContent,
  DriveFileListResult,
  DriveFileMetadata,
  DriveServiceInterface,
  SearchFilesOptions,
  UpdateFileContentOptions,
  UpdateFileMetadataOptions,
} from "../src/drive/service.js";
import { createDriveMcpServer } from "../src/mcp/server.js";

class MockDriveService implements DriveServiceInterface {
  async searchFiles(options: SearchFilesOptions): Promise<DriveFileListResult> {
    return {
      files: [
        {
          id: "doc-1",
          name: `Matched: ${options.query ?? "all"}`,
          mimeType: "application/vnd.google-apps.document",
        },
      ],
    };
  }

  async listFolder(folderId: string = "root"): Promise<DriveFileListResult> {
    return {
      files: [
        {
          id: "child-1",
          name: "Notes.md",
          mimeType: "text/markdown",
          parents: [folderId],
        },
      ],
    };
  }

  async getFileMetadata(fileId: string): Promise<DriveFileMetadata> {
    if (fileId === "missing") {
      throw new Error("File not found: missing");
    }
    return {
      id: fileId,
      name: "Project Plan",
      mimeType: "application/vnd.google-apps.document",
      webViewLink: `https://docs.google.com/document/d/${fileId}/edit`,
    };
  }

  async readFileContent(fileId: string, exportMimeType?: string): Promise<DriveFileContent> {
    if (fileId === "img-1") {
      return {
        fileId,
        name: "diagram.png",
        originalMimeType: "image/png",
        returnedMimeType: "image/png",
        encoding: "base64",
        content: Buffer.from("fake-png-bytes").toString("base64"),
        byteLength: 14,
        exported: false,
      };
    }
    return {
      fileId,
      name: "Spec.gdoc",
      originalMimeType: "application/vnd.google-apps.document",
      returnedMimeType: exportMimeType ?? "text/markdown",
      encoding: "utf8",
      content: "# Hello from Google Drive\n",
      byteLength: 26,
      exported: true,
    };
  }

  async downloadToLocal(fileId: string, destinationPath: string, exportMimeType?: string) {
    return {
      savedPath: destinationPath,
      byteLength: 128,
      mimeType: exportMimeType ?? "application/pdf",
    };
  }

  async createFolder(name: string, parentId?: string): Promise<DriveFileMetadata> {
    return {
      id: "folder-new",
      name,
      mimeType: "application/vnd.google-apps.folder",
      parents: parentId ? [parentId] : ["root"],
    };
  }

  async createFile(options: CreateFileOptions): Promise<DriveFileMetadata> {
    return {
      id: "file-new",
      name: options.name,
      mimeType: options.convertToGoogleMimeType ?? options.mimeType ?? "text/plain",
      parents: options.parentId ? [options.parentId] : ["root"],
    };
  }

  async updateFileContent(options: UpdateFileContentOptions): Promise<DriveFileMetadata> {
    return {
      id: options.fileId,
      name: "UpdatedFile.txt",
      mimeType: options.mimeType ?? "text/plain",
    };
  }

  async updateFileMetadata(options: UpdateFileMetadataOptions): Promise<DriveFileMetadata> {
    return {
      id: options.fileId,
      name: options.name ?? "Renamed.txt",
      mimeType: "text/plain",
      parents: options.moveToFolderId ? [options.moveToFolderId] : ["root"],
      starred: options.starred,
    };
  }

  async setTrashed(fileId: string, trashed: boolean): Promise<DriveFileMetadata> {
    return {
      id: fileId,
      name: "TargetFile",
      mimeType: "text/plain",
      trashed,
    };
  }

  async getChangesStartPageToken(): Promise<string> {
    return "start-token";
  }

  async listChanges(): Promise<DriveChangesPage> {
    return { changes: [] };
  }
}

function collabStatusView(watching: boolean): CollabWatchStatus {
  return {
    enabled: true,
    running: false,
    watching,
    intervalSec: 120,
    watchedProjects: ["demo"],
    pendingEvents: 0,
    lastDetection: "none",
  };
}

class MockCollabService implements CollabServiceInterface {
  public watched = false;
  public marked: Array<{ slug: string; watch: boolean }> = [];
  public selfWrites: Array<string | undefined> = [];
  public trackedFiles = new Set<string>(["state-1"]);
  private events: CollabChangeEvent[] = [];

  async listProjects(): Promise<CollabProjectView[]> {
    return [{ slug: "demo", folderId: "collab-1", watched: true, version: 3, phase: "working" }];
  }

  async markProject(slug: string, watch: boolean): Promise<CollabProjectView> {
    this.marked.push({ slug, watch });
    return { slug, folderId: "collab-1", watched: watch };
  }

  pendingChanges(options: CollabPendingOptions = {}): CollabChangeEvent[] {
    return this.events.filter((event) => event.seq > (options.sinceSeq ?? 0));
  }

  async waitForChanges(options: CollabWaitOptions = {}): Promise<CollabChangeEvent[]> {
    return this.pendingChanges(options);
  }

  startWatch(): CollabWatchStatus {
    this.watched = true;
    return collabStatusView(true);
  }

  stopWatch(): CollabWatchStatus {
    this.watched = false;
    return collabStatusView(false);
  }

  status(): CollabWatchStatus {
    return collabStatusView(this.watched);
  }

  isTrackedStateFile(fileId: string): boolean {
    return this.trackedFiles.has(fileId);
  }

  noteSelfWrite(updatedBy?: string): void {
    this.selfWrites.push(updatedBy);
  }

  setNotifier(): void {
    /* no-op */
  }
}

describe("Google Drive MCP Server", () => {
  const mockDrive = new MockDriveService();
  const mockCollab = new MockCollabService();
  const server = createDriveMcpServer(mockDrive, mockCollab);
  const client = new Client({ name: "test-client", version: "1.0.0" });

  before(async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
  });

  after(async () => {
    await client.close();
    await server.close();
  });

  it("advertises the claude/channel capability", () => {
    const capabilities = client.getServerCapabilities();
    assert.deepEqual(capabilities?.experimental?.["claude/channel"], {});
  });

  it("registers the 10 Drive and 6 collab tools", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "gdrive_collab_list_projects",
      "gdrive_collab_mark_project",
      "gdrive_collab_pending_changes",
      "gdrive_collab_watch_start",
      "gdrive_collab_watch_status",
      "gdrive_collab_watch_stop",
      "gdrive_create_file",
      "gdrive_create_folder",
      "gdrive_download_file",
      "gdrive_get_file_metadata",
      "gdrive_list_folder",
      "gdrive_read_file",
      "gdrive_search_files",
      "gdrive_trash_file",
      "gdrive_update_file_content",
      "gdrive_update_file_metadata",
    ]);
  });

  it("exposes Drive-collab watcher tools and the events resource", async () => {
    const projects = await client.callTool({
      name: "gdrive_collab_list_projects",
      arguments: {},
    });
    assert.equal(
      JSON.parse((projects.content as Array<{ text: string }>)[0].text)[0].slug,
      "demo"
    );

    const marked = await client.callTool({
      name: "gdrive_collab_mark_project",
      arguments: { slug: "demo", watch: true },
    });
    assert.equal(
      JSON.parse((marked.content as Array<{ text: string }>)[0].text).watched,
      true
    );
    assert.deepEqual(mockCollab.marked, [{ slug: "demo", watch: true }]);

    const started = await client.callTool({
      name: "gdrive_collab_watch_start",
      arguments: {},
    });
    assert.equal(JSON.parse((started.content as Array<{ text: string }>)[0].text).watching, true);

    const pending = await client.callTool({
      name: "gdrive_collab_pending_changes",
      arguments: { sinceSeq: 0, limit: 10, waitSec: 0 },
    });
    assert.deepEqual(
      JSON.parse((pending.content as Array<{ text: string }>)[0].text).events,
      []
    );

    const resource = await client.readResource({ uri: "gdrive://collab/events" });
    assert.deepEqual(
      JSON.parse((resource.contents[0] as { text: string }).text).events,
      []
    );

    const stopped = await client.callTool({
      name: "gdrive_collab_watch_stop",
      arguments: {},
    });
    assert.equal(JSON.parse((stopped.content as Array<{ text: string }>)[0].text).watching, false);
  });

  it("remembers updatedBy when this process writes a tracked state.json", async () => {
    await client.callTool({
      name: "gdrive_update_file_content",
      arguments: {
        fileId: "state-1",
        mimeType: "application/json",
        content: JSON.stringify({ protocol: 1, version: 2, updatedBy: "Nova" }),
      },
    });
    assert.deepEqual(mockCollab.selfWrites, ["Nova"]);

    mockCollab.selfWrites.length = 0;
    await client.callTool({
      name: "gdrive_update_file_content",
      arguments: {
        fileId: "unrelated-1",
        mimeType: "application/json",
        content: JSON.stringify({ updatedBy: "Ignored" }),
      },
    });
    assert.deepEqual(mockCollab.selfWrites, []);
  });

  it("searches files and returns JSON results", async () => {
    const result = await client.callTool({
      name: "gdrive_search_files",
      arguments: { query: "Q4 Roadmap", pageSize: 10 },
    });
    assert.equal(result.isError, undefined);
    const textBlock = (result.content as Array<{ type: string; text: string }>)[0];
    const parsed = JSON.parse(textBlock.text);
    assert.equal(parsed.files[0].id, "doc-1");
    assert.equal(parsed.files[0].name, "Matched: Q4 Roadmap");
  });

  it("reads text/Workspace files and raster images appropriately", async () => {
    const docRes = await client.callTool({
      name: "gdrive_read_file",
      arguments: { fileId: "doc-1" },
    });
    const docText = (docRes.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(docText, /# Hello from Google Drive/);

    const imgRes = await client.callTool({
      name: "gdrive_read_file",
      arguments: { fileId: "img-1" },
    });
    const blocks = imgRes.content as Array<{ type: string; mimeType?: string }>;
    assert.equal(blocks.length, 2);
    assert.equal(blocks[1].type, "image");
    assert.equal(blocks[1].mimeType, "image/png");
  });

  it("supports creating folders, creating files, updating metadata, and trashing", async () => {
    const folderRes = await client.callTool({
      name: "gdrive_create_folder",
      arguments: { name: "Agent Workspace" },
    });
    assert.equal(
      JSON.parse((folderRes.content as Array<{ text: string }>)[0].text).id,
      "folder-new"
    );

    const fileRes = await client.callTool({
      name: "gdrive_create_file",
      arguments: {
        name: "summary.md",
        mimeType: "text/markdown",
        content: "# Summary",
        parentId: "folder-new",
      },
    });
    assert.equal(
      JSON.parse((fileRes.content as Array<{ text: string }>)[0].text).id,
      "file-new"
    );

    const moveRes = await client.callTool({
      name: "gdrive_update_file_metadata",
      arguments: { fileId: "file-new", name: "final.md", moveToFolderId: "folder-2" },
    });
    const moved = JSON.parse((moveRes.content as Array<{ text: string }>)[0].text);
    assert.equal(moved.name, "final.md");
    assert.deepEqual(moved.parents, ["folder-2"]);

    const trashRes = await client.callTool({
      name: "gdrive_trash_file",
      arguments: { fileId: "file-new", trashed: true },
    });
    assert.equal(
      JSON.parse((trashRes.content as Array<{ text: string }>)[0].text).trashed,
      true
    );
  });

  it("returns isError=true instead of crashing when Drive API throws", async () => {
    const res = await client.callTool({
      name: "gdrive_get_file_metadata",
      arguments: { fileId: "missing" },
    });
    assert.equal(res.isError, true);
    assert.match(
      (res.content as Array<{ text: string }>)[0].text,
      /File not found: missing/
    );
  });

  it("exposes Drive files via MCP resource template gdrive://files/{fileId}", async () => {
    const res = await client.readResource({ uri: "gdrive://files/doc-1" });
    assert.equal(res.contents.length, 1);
    assert.equal(res.contents[0].mimeType, "text/markdown");
    assert.match((res.contents[0] as { text: string }).text, /# Hello from Google Drive/);
  });
});
