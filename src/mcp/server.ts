import fs from "node:fs";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CollabServiceInterface } from "../collab/watcher.js";
import type {
  DriveServiceInterface,
  UpdateFileContentOptions,
} from "../drive/service.js";

const COLLAB_EVENTS_URI = "gdrive://collab/events";

function formatJson(data: unknown): string {
  return JSON.stringify(data, null, 2);
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    isError: true,
  };
}

function collabUnavailable() {
  return {
    content: [
      {
        type: "text" as const,
        text:
          "Error: the Drive-collab watcher is not available. Set GDRIVE_COLLAB_ENABLED=1 " +
          "and restart the server. See README → Drive Collab.",
      },
    ],
    isError: true,
  };
}

export function createDriveMcpServer(
  driveService: DriveServiceInterface,
  collabService?: CollabServiceInterface
): McpServer {
  const server = new McpServer({
    name: "gdrive-mcp-server",
    version: "1.0.0",
  });

  // Advisory capability for clients that turn a server notification into a new
  // model turn (Claude Code channels). Clients that do not support it ignore
  // the notification; nothing depends on the capability being understood.
  server.server.registerCapabilities({
    experimental: { "claude/channel": {} },
  });

  /**
   * A collaborator writes `state.json` last; remembering its `updatedBy` here
   * lets the watcher ignore the version bump this same process just caused, so
   * the modifying agent is never woken by its own push.
   */
  const noteCollabSelfWrite = (args: UpdateFileContentOptions): void => {
    if (!collabService?.isTrackedStateFile?.(args.fileId)) return;
    let raw = args.content;
    if (raw === undefined && args.localFilePath) {
      try {
        raw = fs.readFileSync(args.localFilePath, "utf8");
      } catch {
        raw = undefined;
      }
    }
    if (raw === undefined) return;
    try {
      const parsed = JSON.parse(raw) as { updatedBy?: unknown };
      collabService.noteSelfWrite?.(
        typeof parsed.updatedBy === "string" ? parsed.updatedBy : undefined
      );
    } catch {
      /* not a state.json payload; nothing to remember */
    }
  };

  // Drive-collab change notifications: a logging message wakes clients that
  // surface server logs, and the resource update lets a client refresh
  // gdrive://collab/events. Both are best-effort; pending events are also
  // readable through the gdrive_collab_pending_changes tool.
  if (collabService?.setNotifier) {
    collabService.setNotifier((events) => {
      void server
        .sendLoggingMessage({
          level: "info",
          logger: "collab",
          data: { type: "collab-changes", events },
        })
        .catch(() => {
          /* client did not declare logging support */
        });
      void server.server
        .sendResourceUpdated({ uri: COLLAB_EVENTS_URI })
        .catch(() => {
          /* client did not subscribe to the resource */
        });
      // Claude Code's channel notification is the only server-push path that
      // can start a model turn. A client opts in with `--channels <server>`;
      // without that opt-in the notification is simply ignored.
      void server.server
        .notification({
          method: "notifications/claude/channel",
          params: {
            content: events.map((event) => event.summary).join("\n"),
            meta: {
              logger: "collab",
              count: String(events.length),
              slugs: events.map((event) => event.slug).join(","),
            },
          },
        })
        .catch(() => {
          /* client does not accept channel notifications */
        });
    });
  }

  // ---------------------------------------------------------------------------
  // MCP Resource: Read any Drive file directly via gdrive://files/{fileId}
  // ---------------------------------------------------------------------------
  server.registerResource(
    "gdrive-file",
    new ResourceTemplate("gdrive://files/{fileId}", { list: undefined }),
    {
      title: "Google Drive File",
      description: "Read or export a Google Drive file directly by its fileId.",
    },
    async (uri, variables) => {
      const fileId = String(variables.fileId ?? "");
      const file = await driveService.readFileContent(fileId);

      if (file.encoding === "base64") {
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: file.returnedMimeType,
              blob: file.content,
            },
          ],
        };
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: file.returnedMimeType,
            text: file.content,
          },
        ],
      };
    }
  );

  // ---------------------------------------------------------------------------
  // 1. Search files
  // ---------------------------------------------------------------------------
  server.registerTool(
    "gdrive_search_files",
    {
      title: "Search Google Drive Files",
      description:
        "Search files and folders in Google Drive by keyword, MIME type, parent folder, or raw Drive v3 query.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Keyword to match in file name or full-text content."),
        rawQuery: z
          .string()
          .optional()
          .describe(
            "Optional raw Google Drive API v3 query expression (e.g. \"modifiedTime > '2026-01-01T00:00:00'\")."
          ),
        mimeType: z
          .string()
          .optional()
          .describe(
            "Filter by exact MIME type (e.g. 'application/vnd.google-apps.document', 'application/pdf')."
          ),
        folderId: z
          .string()
          .optional()
          .describe("Limit search to direct children of this folder ID."),
        includeTrashed: z
          .boolean()
          .optional()
          .default(false)
          .describe("Whether to include files in the trash (default: false)."),
        pageSize: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .default(25)
          .describe("Maximum number of results to return (1-100, default: 25)."),
        pageToken: z
          .string()
          .optional()
          .describe("Pagination token returned by a previous search call."),
        orderBy: z
          .string()
          .optional()
          .default("modifiedTime desc")
          .describe("Sort order (default: 'modifiedTime desc')."),
      },
    },
    async (args) => {
      try {
        const result = await driveService.searchFiles(args);
        return { content: [{ type: "text", text: formatJson(result) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 2. List folder contents
  // ---------------------------------------------------------------------------
  server.registerTool(
    "gdrive_list_folder",
    {
      title: "List Folder Contents",
      description:
        "List files and subfolders inside a Google Drive folder (defaults to 'root' My Drive).",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        folderId: z
          .string()
          .optional()
          .default("root")
          .describe("Folder ID to list (default: 'root')."),
        pageSize: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .default(50)
          .describe("Maximum items per page (1-100, default: 50)."),
        pageToken: z
          .string()
          .optional()
          .describe("Pagination token from a previous call."),
      },
    },
    async ({ folderId, pageSize, pageToken }) => {
      try {
        const result = await driveService.listFolder(folderId, pageSize, pageToken);
        return { content: [{ type: "text", text: formatJson(result) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 3. Get file metadata
  // ---------------------------------------------------------------------------
  server.registerTool(
    "gdrive_get_file_metadata",
    {
      title: "Get File Metadata",
      description:
        "Retrieve detailed metadata for a Google Drive file or folder by fileId.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        fileId: z.string().min(1).describe("The Google Drive file or folder ID."),
      },
    },
    async ({ fileId }) => {
      try {
        const metadata = await driveService.getFileMetadata(fileId);
        return { content: [{ type: "text", text: formatJson(metadata) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 4. Read or export file content
  // ---------------------------------------------------------------------------
  server.registerTool(
    "gdrive_read_file",
    {
      title: "Read Google Drive File",
      description:
        "Read file content from Google Drive. Automatically exports Google Docs (Markdown), Sheets (CSV), Slides (plain text), and Drawings (SVG). Returns UTF-8 text or base64 for binary files.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        fileId: z.string().min(1).describe("The Google Drive file ID to read."),
        exportMimeType: z
          .string()
          .optional()
          .describe(
            "Optional export MIME type for Google Workspace files (e.g. 'text/plain', 'text/markdown', 'text/csv', 'application/pdf')."
          ),
      },
    },
    async ({ fileId, exportMimeType }) => {
      try {
        const file = await driveService.readFileContent(fileId, exportMimeType);

        // If it's a standard raster image, return native MCP image block alongside metadata
        if (
          file.encoding === "base64" &&
          (file.returnedMimeType === "image/png" ||
            file.returnedMimeType === "image/jpeg" ||
            file.returnedMimeType === "image/webp" ||
            file.returnedMimeType === "image/gif")
        ) {
          return {
            content: [
              {
                type: "text",
                text: formatJson({
                  fileId: file.fileId,
                  name: file.name,
                  mimeType: file.returnedMimeType,
                  byteLength: file.byteLength,
                }),
              },
              {
                type: "image",
                data: file.content,
                mimeType: file.returnedMimeType,
              },
            ],
          };
        }

        return {
          content: [
            {
              type: "text",
              text:
                `# ${file.name}\n` +
                `- fileId: ${file.fileId}\n` +
                `- mimeType: ${file.returnedMimeType} (original: ${file.originalMimeType})\n` +
                `- encoding: ${file.encoding}\n` +
                `- byteLength: ${file.byteLength}\n\n` +
                file.content,
            },
          ],
        };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 5. Download file to local disk
  // ---------------------------------------------------------------------------
  server.registerTool(
    "gdrive_download_file",
    {
      title: "Download File to Local Disk",
      description:
        "Download a Google Drive file (or exported Workspace document) directly to a local file path.",
      annotations: { readOnlyHint: false, openWorldHint: true },
      inputSchema: {
        fileId: z.string().min(1).describe("The Google Drive file ID to download."),
        destinationPath: z
          .string()
          .min(1)
          .describe("Local filesystem destination path (parent directories are created automatically)."),
        exportMimeType: z
          .string()
          .optional()
          .describe("Optional export MIME type for Google Workspace files (e.g. 'application/pdf')."),
      },
    },
    async ({ fileId, destinationPath, exportMimeType }) => {
      try {
        const result = await driveService.downloadToLocal(
          fileId,
          destinationPath,
          exportMimeType
        );
        return { content: [{ type: "text", text: formatJson(result) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 6. Create folder
  // ---------------------------------------------------------------------------
  server.registerTool(
    "gdrive_create_folder",
    {
      title: "Create Folder",
      description: "Create a new folder in Google Drive.",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      inputSchema: {
        name: z.string().min(1).describe("Name of the new folder."),
        parentId: z
          .string()
          .optional()
          .describe("Optional parent folder ID (defaults to My Drive root)."),
        description: z.string().optional().describe("Optional folder description."),
      },
    },
    async ({ name, parentId, description }) => {
      try {
        const folder = await driveService.createFolder(name, parentId, description);
        return { content: [{ type: "text", text: formatJson(folder) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 7. Create or upload file
  // ---------------------------------------------------------------------------
  server.registerTool(
    "gdrive_create_file",
    {
      title: "Create or Upload File",
      description:
        "Create a new file in Google Drive from text content, base64 content, or a local file path. Optionally convert uploaded content into a native Google Doc/Sheet/Slides file.",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      inputSchema: {
        name: z.string().min(1).describe("File name in Google Drive."),
        mimeType: z
          .string()
          .optional()
          .default("text/plain")
          .describe("Source content MIME type (e.g. 'text/markdown', 'text/csv', 'application/pdf')."),
        parentId: z
          .string()
          .optional()
          .describe("Optional destination folder ID."),
        description: z.string().optional().describe("Optional file description."),
        content: z
          .string()
          .optional()
          .describe("UTF-8 text content of the file."),
        base64Content: z
          .string()
          .optional()
          .describe("Base64-encoded binary content (alternative to content)."),
        localFilePath: z
          .string()
          .optional()
          .describe("Path to a local file to upload (alternative to content/base64Content)."),
        convertToGoogleMimeType: z
          .string()
          .optional()
          .describe(
            "Optional target Google Workspace MIME type to convert on upload (e.g. 'application/vnd.google-apps.document' or 'application/vnd.google-apps.spreadsheet')."
          ),
      },
    },
    async (args) => {
      try {
        const file = await driveService.createFile(args);
        if (args.content !== undefined || args.localFilePath !== undefined) {
          noteCollabSelfWrite({
            fileId: file.id,
            content: args.content,
            localFilePath: args.localFilePath,
          });
        }
        return { content: [{ type: "text", text: formatJson(file) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 8. Update file content
  // ---------------------------------------------------------------------------
  server.registerTool(
    "gdrive_update_file_content",
    {
      title: "Update File Content",
      description:
        "Replace the content of an existing Google Drive file using UTF-8 text, base64 data, or a local file.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        fileId: z.string().min(1).describe("The Google Drive file ID to update."),
        mimeType: z
          .string()
          .optional()
          .default("text/plain")
          .describe("MIME type of the new content."),
        content: z.string().optional().describe("New UTF-8 text content."),
        base64Content: z.string().optional().describe("New base64-encoded binary content."),
        localFilePath: z.string().optional().describe("Local file path to upload as new content."),
      },
    },
    async (args) => {
      try {
        const updated = await driveService.updateFileContent(args);
        noteCollabSelfWrite(args);
        return { content: [{ type: "text", text: formatJson(updated) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 9. Update file metadata (rename, move, star, description)
  // ---------------------------------------------------------------------------
  server.registerTool(
    "gdrive_update_file_metadata",
    {
      title: "Update File Metadata / Move File",
      description:
        "Rename a file or folder, update its description or starred status, or move it to another folder.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        fileId: z.string().min(1).describe("The Google Drive file or folder ID."),
        name: z.string().min(1).optional().describe("New file or folder name."),
        description: z.string().optional().describe("New description text."),
        starred: z.boolean().optional().describe("Set or unset starred status."),
        moveToFolderId: z
          .string()
          .optional()
          .describe("Move the file into this folder ID (automatically removes existing parents)."),
        addParents: z
          .array(z.string())
          .optional()
          .describe("Advanced: parent folder IDs to add."),
        removeParents: z
          .array(z.string())
          .optional()
          .describe("Advanced: parent folder IDs to remove."),
      },
    },
    async (args) => {
      try {
        const updated = await driveService.updateFileMetadata(args);
        return { content: [{ type: "text", text: formatJson(updated) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 10. Copy file
  // ---------------------------------------------------------------------------
  
  // ---------------------------------------------------------------------------
  // 11. Trash or restore file
  // ---------------------------------------------------------------------------
  server.registerTool(
    "gdrive_trash_file",
    {
      title: "Trash or Restore File",
      description:
        "Safely move a Google Drive file or folder to the Trash (trashed=true) or restore it from the Trash (trashed=false).",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        fileId: z.string().min(1).describe("The file or folder ID."),
        trashed: z
          .boolean()
          .optional()
          .default(true)
          .describe("true to move to trash, false to restore (default: true)."),
      },
    },
    async ({ fileId, trashed }) => {
      try {
        const updated = await driveService.setTrashed(fileId, trashed);
        return { content: [{ type: "text", text: formatJson(updated) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 11. Drive Collab: watch-marked projects and pending change events
  // ---------------------------------------------------------------------------
  server.registerResource(
    "collab-events",
    COLLAB_EVENTS_URI,
    {
      title: "Drive Collab Change Events",
      description:
        "Pending incremental-change events for the Drive-collab projects marked for watching.",
      mimeType: "application/json",
    },
    async (uri) => {
      const events = collabService ? collabService.pendingChanges({ limit: 200 }) : [];
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: formatJson({ events }),
          },
        ],
      };
    }
  );

  server.registerTool(
    "gdrive_collab_list_projects",
    {
      title: "Drive Collab: List Projects",
      description:
        "List the projects registered in the Drive-collab index (slug, folder id, whether the watcher polls it, last seen version).",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {},
    },
    async () => {
      if (!collabService) return collabUnavailable();
      try {
        return { content: [{ type: "text", text: formatJson(await collabService.listProjects()) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "gdrive_collab_mark_project",
    {
      title: "Drive Collab: Mark Project for Watching",
      description:
        "Add or remove a project slug from the watch list in projects/index.json. Watched projects are " +
        "polled incrementally and produce change notifications; everything else is ignored.",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      inputSchema: {
        slug: z.string().min(1).describe("Project slug as registered in projects/index.json."),
        watch: z.boolean().describe("true to watch for incremental changes, false to stop."),
      },
    },
    async ({ slug, watch }) => {
      if (!collabService) return collabUnavailable();
      try {
        return {
          content: [{ type: "text", text: formatJson(await collabService.markProject(slug, watch)) }],
        };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "gdrive_collab_watch_start",
    {
      title: "Drive Collab: Start Watching",
      description:
        "Start the continuous incremental change watcher (it also autostarts with the MCP server). " +
        "Each tick makes one Drive changes.list call and notifies only for watched projects.",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      inputSchema: {},
    },
    async () => {
      if (!collabService) return collabUnavailable();
      try {
        return { content: [{ type: "text", text: formatJson(collabService.startWatch()) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "gdrive_collab_watch_stop",
    {
      title: "Drive Collab: Stop Watching",
      description: "Stop the incremental change watcher. Pending events stay readable.",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      inputSchema: {},
    },
    async () => {
      if (!collabService) return collabUnavailable();
      try {
        return { content: [{ type: "text", text: formatJson(collabService.stopWatch()) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "gdrive_collab_watch_status",
    {
      title: "Drive Collab: Watch Status",
      description:
        "Report whether the collab watcher is running, which projects are watched, the last " +
        "detection path used (changes API or metadata fallback) and any last error.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {},
    },
    async () => {
      if (!collabService) return collabUnavailable();
      try {
        return { content: [{ type: "text", text: formatJson(collabService.status()) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "gdrive_collab_pending_changes",
    {
      title: "Drive Collab: Pending Changes",
      description:
        "Return incremental-change events detected for watched projects. Use sinceSeq to read only new " +
        "events; waitSec long-polls for the next event (max 60) so an agent can wait instead of polling.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        sinceSeq: z
          .number()
          .int()
          .min(0)
          .optional()
          .default(0)
          .describe("Only return events with a sequence number greater than this."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .default(50)
          .describe("Maximum number of events to return."),
        waitSec: z
          .number()
          .int()
          .min(0)
          .max(60)
          .optional()
          .default(0)
          .describe("Seconds to wait for the next event; 0 returns immediately."),
      },
    },
    async ({ sinceSeq, limit, waitSec }) => {
      if (!collabService) return collabUnavailable();
      try {
        const events =
          waitSec > 0
            ? await collabService.waitForChanges({ sinceSeq, limit, timeoutSec: waitSec })
            : collabService.pendingChanges({ sinceSeq, limit });
        return { content: [{ type: "text", text: formatJson({ events }) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  return server;
}
