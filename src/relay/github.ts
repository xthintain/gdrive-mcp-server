/**
 * Minimal GitHub REST client used only for seed mode (creating a repository).
 * Pushing itself stays with git, authenticated by the same token through
 * http.extraheader.
 */

const API = "https://api.github.com";

export interface RepoLookup {
  exists: boolean;
  empty: boolean;
  private?: boolean;
  fullName?: string;
  defaultBranch?: string;
}

export function parseOwnerRepo(remote: string): { owner: string; name: string } | undefined {
  const match =
    /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(remote) ??
    /^([\w.-]+)\/([\w.-]+)$/.exec(remote);
  if (!match) return undefined;
  return { owner: match[1], name: match[2].replace(/\.git$/i, "") };
}

export class GitHubClient {
  constructor(private readonly token: string) {}

  private async request<T>(
    method: string,
    path: string,
    body?: unknown
  ): Promise<{ status: number; data: T | undefined; message?: string }> {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let data: T | undefined;
    try {
      data = text ? (JSON.parse(text) as T) : undefined;
    } catch {
      data = undefined;
    }
    const message =
      data && typeof data === "object" && "message" in data
        ? String((data as { message?: unknown }).message)
        : text.slice(0, 300) || undefined;
    return { status: response.status, data, message };
  }

  async getRepo(owner: string, name: string): Promise<RepoLookup> {
    const res = await this.request<{
      full_name?: string;
      private?: boolean;
      default_branch?: string;
      size?: number;
    }>("GET", `/repos/${owner}/${name}`);
    if (res.status === 404) return { exists: false, empty: true };
    if (res.status !== 200 || !res.data) {
      throw new Error(`GitHub GET /repos/${owner}/${name} failed (${res.status}): ${res.message ?? "unknown"}`);
    }
    // `size` is in KB of the repository; 0 means no commits yet.
    return {
      exists: true,
      empty: (res.data.size ?? 0) === 0,
      private: res.data.private,
      fullName: res.data.full_name,
      defaultBranch: res.data.default_branch,
    };
  }

  /** Branch tips of an existing repository (empty array = no commits). */
  async listBranches(
    owner: string,
    name: string
  ): Promise<Array<{ name: string; commitSha: string }>> {
    const res = await this.request<Array<{ name?: string; commit?: { sha?: string } }>>(
      "GET",
      `/repos/${owner}/${name}/branches?per_page=100`
    );
    if (res.status === 404) return [];
    if (res.status !== 200 || !Array.isArray(res.data)) {
      throw new Error(
        `GitHub GET /repos/${owner}/${name}/branches failed (${res.status}): ${res.message ?? "unknown"}`
      );
    }
    return res.data
      .filter((branch): branch is { name: string; commit?: { sha?: string } } =>
        typeof branch.name === "string"
      )
      .map((branch) => ({ name: branch.name, commitSha: branch.commit?.sha ?? "" }));
  }

  async createRepo(options: {
    owner?: string;
    /** true when `owner` is the authenticated user (POST /user/repos, not /orgs/...). */
    personal?: boolean;
    name: string;
    private: boolean;
    description?: string;
  }): Promise<{ fullName: string; htmlUrl: string }> {
    const path = options.owner && !options.personal ? `/orgs/${options.owner}/repos` : "/user/repos";
    const res = await this.request<{ full_name?: string; html_url?: string }>("POST", path, {
      name: options.name,
      private: options.private,
      description: options.description,
      auto_init: false,
    });
    if (res.status !== 201 || !res.data) {
      throw new Error(
        `GitHub POST ${path} failed (${res.status}): ${res.message ?? "unknown"}`
      );
    }
    return {
      fullName: res.data.full_name ?? `${options.owner ?? ""}/${options.name}`,
      htmlUrl: res.data.html_url ?? `https://github.com/${res.data.full_name ?? options.name}`,
    };
  }

  async whoAmI(): Promise<string> {
    const res = await this.request<{ login?: string }>("GET", "/user");
    if (res.status !== 200 || !res.data?.login) {
      throw new Error(`GitHub GET /user failed (${res.status}): ${res.message ?? "unknown"}`);
    }
    return res.data.login;
  }
}
