import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type {
  CreateFileOptions,
  DriveFileContent,
  DriveFileListResult,
  DriveFileMetadata,
  DrivePermission,
  DriveServiceInterface,
  SearchFilesOptions,
  ShareFileOptions,
  UpdateFileContentOptions,
  UpdateFileMetadataOptions,
} from "../src/drive/service.js";
import { createDriveMcpServer } from "../src/mcp/server.js";
import type {
  CheckNowOptions,
  CheckNowResult,
  RelayServiceInterface,
  RelayStatusView,
} from "../src/relay/service.js";
import type {
  RelayFeedbackView,
  RelayRunSummary,
  SubmissionRow,
} from "../src/relay/types.js";

class MockDriveService implements DriveServiceInterface {
  public deletedIds: string[] = [];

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

  async copyFile(fileId: string, newName?: string): Promise<DriveFileMetadata> {
    return {
      id: `${fileId}-copy`,
      name: newName ?? "Copy of File",
      mimeType: "text/plain",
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

  async deleteFilePermanently(fileId: string): Promise<{ fileId: string; deleted: true }> {
    this.deletedIds.push(fileId);
    return { fileId, deleted: true };
  }

  async listPermissions(): Promise<DrivePermission[]> {
    return [
      { id: "perm-1", type: "user", role: "writer", emailAddress: "alice@example.com" },
    ];
  }

  async shareFile(options: ShareFileOptions): Promise<DrivePermission> {
    return {
      id: "perm-new",
      type: options.type,
      role: options.role,
      emailAddress: options.emailAddress,
      domain: options.domain,
    };
  }

  async revokePermission(fileId: string, permissionId: string) {
    return { fileId, permissionId, revoked: true as const };
  }
}

function statusView(watching: boolean): RelayStatusView {
  return {
    enabled: true,
    running: false,
    watching,
    onDemand: true,
    suspended: !watching,
    idleSuspendSec: 300,
    intervalSec: 60,
    config: { repos: ["demo"] },
  };
}

class MockRelayService implements RelayServiceInterface {
  public checkCalls = 0;
  public watched = false;
  public wakes = 0;

  async checkNow(options: CheckNowOptions = {}): Promise<CheckNowResult> {
    this.checkCalls += 1;
    const summary: RelayRunSummary = {
      runId: "relay-test",
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:00:01.000Z",
      processed: 1,
      skipped: 0,
      results: [{ repo: "demo", submission: "quick_20260101T000000Z_abc1234_0123456789ab_fix.patch", state: "applied" }],
      errors: [],
    };
    return { started: true, running: false, summary, lastRun: summary };
  }

  async listSubmissions(filter: { repo?: string } = {}): Promise<SubmissionRow[]> {
    return [
      {
        repo: filter.repo ?? "demo",
        area: "inbox",
        submission: "series_20260101T000000Z_main",
        mode: "series",
        state: "uploaded",
      },
    ];
  }

  async readFeedback(repo: string, submission: string): Promise<RelayFeedbackView> {
    return { repo, submission, state: "applied", feedback: "# applied\n" };
  }

  startWatch(options: { onDemand?: boolean } = {}): RelayStatusView {
    void options;
    this.watched = true;
    return statusView(true);
  }

  stopWatch(): RelayStatusView {
    this.watched = false;
    return statusView(false);
  }

  status(): RelayStatusView {
    return statusView(this.watched);
  }

  wake(): void {
    this.wakes += 1;
  }
}

describe("Google Drive MCP Server", () => {
  const mockDrive = new MockDriveService();
  const mockRelay = new MockRelayService();
  const server = createDriveMcpServer(mockDrive, mockRelay);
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

  it("registers all 20 expected read/write/relay tools", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "gdrive_copy_file",
      "gdrive_create_file",
      "gdrive_create_folder",
      "gdrive_delete_file",
      "gdrive_download_file",
      "gdrive_get_file_metadata",
      "gdrive_list_folder",
      "gdrive_list_permissions",
      "gdrive_manage_sharing",
      "gdrive_read_file",
      "gdrive_relay_check_now",
      "gdrive_relay_list_submissions",
      "gdrive_relay_read_feedback",
      "gdrive_relay_watch_start",
      "gdrive_relay_watch_status",
      "gdrive_relay_watch_stop",
      "gdrive_search_files",
      "gdrive_trash_file",
      "gdrive_update_file_content",
      "gdrive_update_file_metadata",
    ]);
  });

  it("exposes relay automation tools backed by the relay service", async () => {
    const check = await client.callTool({
      name: "gdrive_relay_check_now",
      arguments: { wait: true },
    });
    const parsed = JSON.parse((check.content as Array<{ text: string }>)[0].text);
    assert.equal(parsed.summary.processed, 1);
    assert.equal(mockRelay.checkCalls, 1);

    const list = await client.callTool({
      name: "gdrive_relay_list_submissions",
      arguments: { repo: "demo" },
    });
    assert.equal(
      JSON.parse((list.content as Array<{ text: string }>)[0].text)[0].state,
      "uploaded"
    );

    const started = await client.callTool({
      name: "gdrive_relay_watch_start",
      arguments: {},
    });
    assert.equal(JSON.parse((started.content as Array<{ text: string }>)[0].text).watching, true);

    const stopped = await client.callTool({
      name: "gdrive_relay_watch_stop",
      arguments: {},
    });
    assert.equal(JSON.parse((stopped.content as Array<{ text: string }>)[0].text).watching, false);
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

  it("blocks permanent deletion unless confirm=true", async () => {
    const blocked = await client.callTool({
      name: "gdrive_delete_file",
      arguments: { fileId: "file-123", confirm: false },
    });
    assert.equal(blocked.isError, true);
    assert.equal(mockDrive.deletedIds.length, 0);

    const allowed = await client.callTool({
      name: "gdrive_delete_file",
      arguments: { fileId: "file-123", confirm: true },
    });
    assert.equal(allowed.isError, undefined);
    assert.deepEqual(mockDrive.deletedIds, ["file-123"]);
  });

  it("manages sharing permissions and validates required arguments", async () => {
    const invalid = await client.callTool({
      name: "gdrive_manage_sharing",
      arguments: { action: "grant", fileId: "doc-1" },
    });
    assert.equal(invalid.isError, true);

    const granted = await client.callTool({
      name: "gdrive_manage_sharing",
      arguments: {
        action: "grant",
        fileId: "doc-1",
        type: "user",
        role: "reader",
        emailAddress: "bob@example.com",
      },
    });
    assert.equal(
      JSON.parse((granted.content as Array<{ text: string }>)[0].text).emailAddress,
      "bob@example.com"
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
