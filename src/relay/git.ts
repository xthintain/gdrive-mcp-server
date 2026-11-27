import fs from "node:fs";
import path from "node:path";
import type { CommandResult, CommandRunner } from "./command.js";

export interface GitOptions {
  cwd?: string;
  timeoutMs?: number;
}

export interface GitIdentity {
  name: string;
  email: string;
}

/**
 * Thin wrapper over the `git` CLI. The token, when present, is injected through
 * GIT_CONFIG_COUNT as an http.extraheader for github.com so it never appears in
 * argv, in the remote URL, or in `git remote -v`.
 */
export interface GitWorkspaceOptions {
  /**
   * Empty directory used as core.hooksPath for every git invocation, so
   * repository code cannot leave a hook that later runs with the token in its
   * environment.
   */
  hooksPath?: string;
}

export class GitWorkspace {
  constructor(
    private readonly runner: CommandRunner,
    private readonly token?: string,
    private readonly identity: GitIdentity = { name: "gdrive-relay", email: "gdrive-relay@localhost" },
    private readonly options: GitWorkspaceOptions = {}
  ) {
    if (this.options.hooksPath) {
      try {
        fs.mkdirSync(this.options.hooksPath, { recursive: true });
      } catch {
        /* the env below is harmless if the directory is missing */
      }
    }
  }

  env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      ...extra,
    };

    const overrides: Array<[string, string]> = [];
    if (this.options.hooksPath) overrides.push(["core.hooksPath", this.options.hooksPath]);
    if (this.token) {
      overrides.push([
        "http.https://github.com/.extraheader",
        `Authorization: Basic ${Buffer.from(`x-access-token:${this.token}`).toString("base64")}`,
      ]);
    }
    if (overrides.length > 0) {
      env.GIT_CONFIG_COUNT = String(overrides.length);
      overrides.forEach(([key, value], index) => {
        env[`GIT_CONFIG_KEY_${index}`] = key;
        env[`GIT_CONFIG_VALUE_${index}`] = value;
      });
    }
    return env;
  }

  run(args: string[], options: GitOptions = {}): Promise<CommandResult> {
    return this.runner.run("git", args, {
      cwd: options.cwd,
      timeoutMs: options.timeoutMs ?? 300_000,
      env: this.env(),
    });
  }

  async version(): Promise<CommandResult> {
    return this.run(["--version"], { timeoutMs: 15_000 });
  }

  async ensureClone(dir: string, remote: string): Promise<CommandResult> {
    if (fs.existsSync(path.join(dir, ".git"))) {
      // The relay config may point at a different remote (or the cached clone
      // may have lost its origin); restore it before fetching.
      const current = await this.remoteUrl(dir);
      if (current !== remote) {
        const set = await this.setRemote(dir, "origin", remote);
        if (set.code !== 0) return set;
      }
      return this.fetch(dir);
    }
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const clone = await this.run(["clone", remote, dir], { timeoutMs: 900_000 });
    if (clone.code !== 0) return clone;
    return this.configureIdentity(dir);
  }

  /** A throwaway repository used where git needs one (bundle verify). */
  async initRepo(dir: string): Promise<CommandResult> {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    return this.run(["init", "-q", dir]);
  }

  async configureIdentity(dir: string): Promise<CommandResult> {
    const name = await this.run(["config", "user.name", this.identity.name], { cwd: dir });
    if (name.code !== 0) return name;
    return this.run(["config", "user.email", this.identity.email], { cwd: dir });
  }

  async fetch(dir: string, remote = "origin"): Promise<CommandResult> {
    return this.run(["fetch", "--prune", remote], { cwd: dir, timeoutMs: 900_000 });
  }

  async revParse(dir: string, ref: string): Promise<CommandResult> {
    return this.run(["rev-parse", "--verify", `${ref}^{commit}`], { cwd: dir });
  }

  async treeOf(dir: string, ref = "HEAD"): Promise<CommandResult> {
    return this.run(["rev-parse", `${ref}^{tree}`], { cwd: dir });
  }

  async checkoutNewBranch(dir: string, name: string, base: string): Promise<CommandResult> {
    return this.run(["checkout", "-B", name, base], { cwd: dir });
  }

  async checkout(dir: string, ref: string): Promise<CommandResult> {
    return this.run(["checkout", "-f", ref], { cwd: dir });
  }

  async applyPatches(dir: string, patches: string[]): Promise<CommandResult> {
    // `--` so a patch path can never be parsed as an option; gpgsign off so
    // `git am` never blocks on a signing agent on the receiver's machine.
    return this.run(["-c", "commit.gpgsign=false", "am", "--3way", "--", ...patches], {
      cwd: dir,
      timeoutMs: 300_000,
    });
  }

  async abortAm(dir: string): Promise<CommandResult> {
    return this.run(["am", "--abort"], { cwd: dir });
  }

  /** Put a shared clone back into a usable state after a killed am/test run. */
  async sanitize(dir: string, ref: string): Promise<void> {
    await this.run(["am", "--abort"], { cwd: dir });
    await this.run(["rebase", "--abort"], { cwd: dir });
    try {
      fs.rmSync(path.join(dir, ".git", "index.lock"), { force: true });
    } catch {
      /* best effort */
    }
    await this.run(["reset", "--hard", ref], { cwd: dir, timeoutMs: 120_000 });
    await this.run(["clean", "-fd"], { cwd: dir, timeoutMs: 120_000 });
  }

  async cloneBundle(bundlePath: string, dir: string): Promise<CommandResult> {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    return this.run(["clone", bundlePath, dir], { timeoutMs: 900_000 });
  }

  /**
   * Local clone used as the test sandbox: it gets its own .git, so code under
   * test cannot rewrite the config/hooks of the clone that will push.
   */
  async cloneLocal(dir: string, dest: string): Promise<CommandResult> {
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    return this.run(["clone", "--quiet", "--local", dir, dest], { timeoutMs: 900_000 });
  }

  async bundleVerify(bundlePath: string, cwd?: string): Promise<CommandResult> {
    // A range bundle's prerequisites must exist in the repository, so pass cwd
    // whenever the bundle was built as `<base>..HEAD` (bundle mode).
    return this.run(["bundle", "verify", "--", bundlePath], { cwd, timeoutMs: 300_000 });
  }

  async fetchBundle(dir: string, bundlePath: string, refspec: string): Promise<CommandResult> {
    return this.run(["fetch", "--", bundlePath, refspec], { cwd: dir, timeoutMs: 600_000 });
  }

  async fetchRef(
    dir: string,
    remote: string,
    ref: string,
    localRef: string
  ): Promise<CommandResult> {
    return this.run(["fetch", remote, `+${ref}:${localRef}`], { cwd: dir, timeoutMs: 900_000 });
  }

  async remoteUrl(dir: string, name = "origin"): Promise<string | undefined> {
    const res = await this.run(["remote", "get-url", name], { cwd: dir });
    return res.code === 0 ? res.stdout.trim() || undefined : undefined;
  }

  /**
   * Local config keys that can redirect a transfer or run code with the token
   * in its environment. Repository code under test shares this clone, so a
   * successful test run must not be able to leave any of these behind.
   */
  async suspiciousConfig(dir: string, scope: "local" | "all" = "local"): Promise<string[]> {
    const pattern =
      "^(url|http|credential|include)\\.|^core\\.(hooksPath|fsmonitor|editor|pager)$";
    const scopes = scope === "all" ? ["--local", "--global"] : ["--local"];
    const lines: string[] = [];
    for (const flag of scopes) {
      const res = await this.run(["config", flag, "--get-regexp", pattern], {
        cwd: dir,
        timeoutMs: 30_000,
      });
      if (res.code === 0) {
        lines.push(
          ...res.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .map((line) => `${flag === "--global" ? "global:" : "local:"}${line}`)
        );
      }
    }
    return lines;
  }

  async pushTo(
    dir: string,
    url: string,
    refspec: string,
    hooksPath?: string
  ): Promise<CommandResult> {
    const config = hooksPath ? ["-c", `core.hooksPath=${hooksPath}`] : [];
    return this.run([...config, "push", url, refspec], { cwd: dir, timeoutMs: 900_000 });
  }

  async pushBranchTo(
    dir: string,
    url: string,
    branch: string,
    hooksPath?: string
  ): Promise<CommandResult> {
    return this.pushTo(dir, url, `${branch}:refs/heads/${branch}`, hooksPath);
  }

  async pushTagsTo(dir: string, url: string, hooksPath?: string): Promise<CommandResult> {
    return this.pushTo(dir, url, "--tags", hooksPath);
  }

  async fetchRefFrom(
    dir: string,
    url: string,
    ref: string,
    localRef: string
  ): Promise<CommandResult> {
    return this.run(["fetch", url, `+${ref}:${localRef}`], { cwd: dir, timeoutMs: 900_000 });
  }

  /** Remote branch shorthand names (origin/main, origin/release/1.x, ...). */
  async remoteBranches(dir: string, remote = "origin"): Promise<string[]> {
    const res = await this.run(
      ["for-each-ref", "--format=%(refname:short)", `refs/remotes/${remote}`],
      { cwd: dir }
    );
    return res.code === 0
      ? res.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
      : [];
  }

  async push(dir: string, refspec: string): Promise<CommandResult> {
    return this.run(["push", "origin", refspec], { cwd: dir, timeoutMs: 900_000 });
  }

  async pushBranch(dir: string, branch: string): Promise<CommandResult> {
    return this.run(["push", "-u", "origin", branch], { cwd: dir, timeoutMs: 900_000 });
  }

  async pushTags(dir: string): Promise<CommandResult> {
    return this.run(["push", "origin", "--tags"], { cwd: dir, timeoutMs: 900_000 });
  }

  async lsRemote(url: string): Promise<CommandResult> {
    return this.run(["ls-remote", "--heads", "--tags", url], { timeoutMs: 60_000 });
  }

  async statusPorcelain(dir: string): Promise<CommandResult> {
    return this.run(["status", "--porcelain"], { cwd: dir });
  }

  async setRemote(dir: string, name: string, url: string): Promise<CommandResult> {
    const existing = await this.run(["remote", "get-url", name], { cwd: dir });
    if (existing.code === 0) {
      return this.run(["remote", "set-url", name, url], { cwd: dir });
    }
    return this.run(["remote", "add", name, url], { cwd: dir });
  }

  /** "origin/main" -> "main"; falls back to the configured name. */
  async originHeadBranch(dir: string): Promise<string | undefined> {
    const res = await this.run(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], {
      cwd: dir,
      timeoutMs: 30_000,
    });
    if (res.code !== 0) return undefined;
    const value = res.stdout.trim();
    return value.startsWith("origin/") ? value.slice("origin/".length) : undefined;
  }

  async localBranches(dir: string): Promise<string[]> {
    const res = await this.run(["branch", "--format=%(refname:short)"], { cwd: dir });
    return res.code === 0
      ? res.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
      : [];
  }
}
