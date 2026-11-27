import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { DriveServiceInterface } from "../drive/service.js";
import type { RelayServiceInterface } from "../relay/service.js";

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

function relayUnavailable() {
  return {
    content: [
      {
        type: "text" as const,
        text:
          "Error: patch-relay automation is not configured. Add relay.config.json (or " +
          "GDRIVE_RELAY_CONFIG) and restart the server. See README → Relay microservice.",
      },
    ],
    isError: true,
  };
}

export function createDriveMcpServer(
  driveService: DriveServiceInterface,
  relayService?: RelayServiceInterface
): McpServer {
  const server = new McpServer({
    name: "gdrive-mcp-server",
    version: "1.0.0",
  });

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
  server.registerTool(
    "gdrive_copy_file",
    {
      title: "Copy File",
      description: "Create a copy of an existing Google Drive file.",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      inputSchema: {
        fileId: z.string().min(1).describe("The source file ID to copy."),
        newName: z.string().optional().describe("Optional name for the copied file."),
        parentId: z.string().optional().describe("Optional destination folder ID."),
      },
    },
    async ({ fileId, newName, parentId }) => {
      try {
        const copied = await driveService.copyFile(fileId, newName, parentId);
        return { content: [{ type: "text", text: formatJson(copied) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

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
  // 12. Permanently delete file (explicit confirmation safeguard)
  // ---------------------------------------------------------------------------
  server.registerTool(
    "gdrive_delete_file",
    {
      title: "Permanently Delete File",
      description:
        "IRREVERSIBLE: Permanently delete a file or folder bypassing the Trash. Prefer gdrive_trash_file unless permanent deletion is explicitly requested. Requires confirm=true.",
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      inputSchema: {
        fileId: z.string().min(1).describe("The file or folder ID to permanently delete."),
        confirm: z
          .boolean()
          .describe("Must be set to true to confirm irreversible permanent deletion."),
      },
    },
    async ({ fileId, confirm }) => {
      if (!confirm) {
        return {
          content: [
            {
              type: "text",
              text: "Aborted: permanent deletion requires confirm=true. Use gdrive_trash_file for reversible deletion.",
            },
          ],
          isError: true,
        };
      }
      try {
        const result = await driveService.deleteFilePermanently(fileId);
        return { content: [{ type: "text", text: formatJson(result) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 13. List permissions
  // ---------------------------------------------------------------------------
  server.registerTool(
    "gdrive_list_permissions",
    {
      title: "List File Permissions",
      description: "List who has access to a Google Drive file or folder.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        fileId: z.string().min(1).describe("The Google Drive file or folder ID."),
      },
    },
    async ({ fileId }) => {
      try {
        const permissions = await driveService.listPermissions(fileId);
        return { content: [{ type: "text", text: formatJson({ fileId, permissions }) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 14. Manage sharing (grant or revoke)
  // ---------------------------------------------------------------------------
  server.registerTool(
    "gdrive_manage_sharing",
    {
      title: "Manage File Sharing",
      description: "Grant or revoke sharing permissions on a Google Drive file or folder.",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      inputSchema: {
        action: z.enum(["grant", "revoke"]).describe("Whether to grant or revoke a permission."),
        fileId: z.string().min(1).describe("The Google Drive file or folder ID."),
        type: z
          .enum(["user", "group", "domain", "anyone"])
          .optional()
          .describe("Required when action='grant': grantee type."),
        role: z
          .enum(["reader", "commenter", "writer"])
          .optional()
          .describe("Required when action='grant': access role."),
        emailAddress: z
          .string()
          .email()
          .optional()
          .describe("Email address when type is 'user' or 'group'."),
        domain: z
          .string()
          .optional()
          .describe("Domain name when type is 'domain'."),
        sendNotificationEmail: z
          .boolean()
          .optional()
          .default(false)
          .describe("Whether Google should email the recipient (default: false)."),
        permissionId: z
          .string()
          .optional()
          .describe("Required when action='revoke': the permission ID to remove."),
      },
    },
    async (args) => {
      try {
        if (args.action === "grant") {
          if (!args.type || !args.role) {
            return {
              content: [
                { type: "text", text: "Error: 'type' and 'role' are required when action='grant'." },
              ],
              isError: true,
            };
          }
          const permission = await driveService.shareFile({
            fileId: args.fileId,
            type: args.type,
            role: args.role,
            emailAddress: args.emailAddress,
            domain: args.domain,
            sendNotificationEmail: args.sendNotificationEmail,
          });
          return { content: [{ type: "text", text: formatJson(permission) }] };
        }

        if (!args.permissionId) {
          return {
            content: [
              { type: "text", text: "Error: 'permissionId' is required when action='revoke'." },
            ],
            isError: true,
          };
        }
        const revoked = await driveService.revokePermission(args.fileId, args.permissionId);
        return { content: [{ type: "text", text: formatJson(revoked) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 15. Relay: run one automation cycle now
  // ---------------------------------------------------------------------------
  server.registerTool(
    "gdrive_relay_check_now",
    {
      title: "Patch Relay: Check Now",
      description:
        "Run one patch-relay automation cycle immediately: scan <root>/<repo>/inbox for submissions, verify, test, push to a relay branch (or create the repository in seed mode) and write feedback to Drive. Set wait=false to start it in the background.",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      inputSchema: {
        wait: z
          .boolean()
          .optional()
          .default(true)
          .describe("true: wait for the cycle and return its summary; false: return immediately."),
      },
    },
    async ({ wait }) => {
      if (!relayService) return relayUnavailable();
      try {
        const result = await relayService.checkNow({ wait });
        return { content: [{ type: "text", text: formatJson(result) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 16. Relay: list submissions
  // ---------------------------------------------------------------------------
  server.registerTool(
    "gdrive_relay_list_submissions",
    {
      title: "Patch Relay: List Submissions",
      description:
        "List patch-relay submissions (inbox/applied/rejected) with their latest status state and age.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        repo: z
          .string()
          .optional()
          .describe("Only list submissions for this repository folder name."),
      },
    },
    async ({ repo }) => {
      if (!relayService) return relayUnavailable();
      try {
        const rows = await relayService.listSubmissions({ repo });
        return { content: [{ type: "text", text: formatJson(rows) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 17. Relay: read feedback for one submission
  // ---------------------------------------------------------------------------
  server.registerTool(
    "gdrive_relay_read_feedback",
    {
      title: "Patch Relay: Read Feedback",
      description:
        "Read the receiver's feedback.md, result.json / reject.json / needs-human.json and status.json for one submission (use gdrive_relay_list_submissions to find names).",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        repo: z.string().min(1).describe("Repository folder name under the relay root."),
        submission: z
          .string()
          .min(1)
          .describe("Submission folder name, or quick_*.patch file name."),
      },
    },
    async ({ repo, submission }) => {
      if (!relayService) return relayUnavailable();
      try {
        const view = await relayService.readFeedback(repo, submission);
        return { content: [{ type: "text", text: formatJson(view) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 18. Relay: start watching
  // ---------------------------------------------------------------------------
  server.registerTool(
    "gdrive_relay_watch_start",
    {
      title: "Patch Relay: Start Watching",
      description:
        "Start the background loop that checks Drive for submissions every interval (default 60 s). " +
        "Calling this also switches a plugin-armed (on-demand) loop to continuous polling without idle suspension.",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      inputSchema: {},
    },
    async () => {
      if (!relayService) return relayUnavailable();
      try {
        return { content: [{ type: "text", text: formatJson(relayService.startWatch()) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 19. Relay: stop watching
  // ---------------------------------------------------------------------------
  server.registerTool(
    "gdrive_relay_watch_stop",
    {
      title: "Patch Relay: Stop Watching",
      description: "Stop the background relay loop (a cycle already running is allowed to finish).",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      inputSchema: {},
    },
    async () => {
      if (!relayService) return relayUnavailable();
      try {
        return { content: [{ type: "text", text: formatJson(relayService.stopWatch()) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 20. Relay: watch status
  // ---------------------------------------------------------------------------
  server.registerTool(
    "gdrive_relay_watch_status",
    {
      title: "Patch Relay: Watch Status",
      description:
        "Report whether the relay loop is watching, whether it runs on demand (woken by MCP requests) " +
        "or is suspended after idle time, when it last ran, its last summary and the effective (redacted) configuration.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {},
    },
    async () => {
      if (!relayService) return relayUnavailable();
      try {
        return { content: [{ type: "text", text: formatJson(relayService.status()) }] };
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  return server;
}
