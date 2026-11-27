import { spawn } from "node:child_process";

export interface CommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Max bytes kept from each of stdout/stderr (default 4 MB). */
  maxBytes?: number;
}

export interface CommandResult {
  command: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export interface CommandRunner {
  run(command: string, args: string[], options?: CommandOptions): Promise<CommandResult>;
}

interface SpawnSpec {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxBytes: number;
  cwd?: string;
}

function collect(
  stream: NodeJS.ReadableStream | null,
  maxBytes: number
): { text: () => string } {
  let kept = "";
  let total = 0;
  let truncated = false;
  stream?.on("data", (chunk: Buffer) => {
    total += chunk.byteLength;
    if (kept.length >= maxBytes) {
      truncated = true;
      return;
    }
    kept += chunk.toString("utf8");
    if (kept.length > maxBytes) {
      kept = kept.slice(0, maxBytes);
      truncated = true;
    }
  });
  return {
    text: () => (truncated ? `${kept}\n... [output truncated at ${maxBytes} bytes, total ~${total}]` : kept),
  };
}

export function spawnCommandRunner(defaultMaxBytes = 4 * 1024 * 1024): CommandRunner {
  return {
    run(command: string, args: string[], options: CommandOptions = {}): Promise<CommandResult> {
      const spec: SpawnSpec = {
        command,
        args,
        env: options.env,
        cwd: options.cwd,
        timeoutMs: options.timeoutMs ?? 120_000,
        maxBytes: options.maxBytes ?? defaultMaxBytes,
      };
      return runSpawn(spec);
    },
  };
}

function runSpawn(spec: SpawnSpec): Promise<CommandResult> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: spec.env ?? process.env,
        windowsHide: true,
        // A POSIX process group lets the timeout kill the whole tree, not just sh.
        detached: process.platform !== "win32",
      });
    } catch (err) {
      resolve({
        command: [spec.command, ...spec.args].join(" "),
        code: null,
        signal: null,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    const stdout = collect(child.stdout, spec.maxBytes);
    const stderr = collect(child.stderr, spec.maxBytes);
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      const pid = child.pid;
      if (!pid) return;
      if (process.platform === "win32") {
        try {
          // cmd.exe must not survive: its children (node, npm, go) keep running.
          spawn("taskkill", ["/pid", String(pid), "/t", "/f"], {
            windowsHide: true,
            stdio: "ignore",
          });
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            /* already gone */
          }
        }
        return;
      }
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }
    }, spec.timeoutMs);

    const settle = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      resolve({
        command: [spec.command, ...spec.args].join(" "),
        code,
        signal,
        stdout: stdout.text(),
        stderr: stderr.text(),
        timedOut,
        durationMs: Date.now() - startedAt,
      });
    };

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        command: [spec.command, ...spec.args].join(" "),
        code: null,
        signal: null,
        stdout: stdout.text(),
        stderr: `${stderr.text()}\n${err.message}`.trim(),
        timedOut,
        durationMs: Date.now() - startedAt,
      });
    });
    child.on("close", settle);
  });
}
