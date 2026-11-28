import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { WebSocket } from "ws";
import { ChatLink } from "./chat-link.ts";
import type {
  ChatStreamEvent,
  RepoBranchChangedFile,
  RepoBranchCommitItem,
  RepoBranchComparison,
  RepoBranchDetailPayload,
  RepoGitGraphCommit,
  RepoGitGraphRef,
  RepoLocalBranchInfo,
} from "../../app/lib/types.ts";
import { bridgeCatalogPaths, detectBridgeCatalog, type BridgeCatalog, type BridgeCatalogConfig } from "./catalog.ts";
import { chatWatchdog, chatTimeoutMessage, type ChatTimeoutReason } from "./chat-timeouts.ts";
import { readCodexAccount } from "./codex-account.ts";
import { readGeminiAccount } from "./gemini-account.ts";
import { sanitizeSidebarAccount, type AccountProvider } from "../../server/sidebar-accounts.ts";
import { checkChat, datasourceValues, runLocalChat, type ChatStart } from "./runner.ts";
import { pushChangedShadowFiles, snapshotShadowFiles, syncSpace, validProjectId, type WorkspaceRpc } from "./space-sync.ts";
import type { RunChatTurnResult } from "../../server/codex-chat.ts";

interface Project {
  workdir: string;
  allow_datasource_secrets?: boolean;
  bound_via_web?: boolean;
}
interface Config extends BridgeCatalogConfig {
  server_url: string;
  agent_token: string;
  allowed_roots?: string[];
  max_concurrency?: number;
  accept_cli_runs?: boolean;
  cache_dir?: string;
  projects?: Record<string, Project>;
}
export const BRIDGE_VERSION = "2.0.0";

export interface BridgeDaemonOptions {
  configPath: string;
  cacheDir?: string;
  homeDir?: string;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  disconnectGraceMs?: number;
  accountRefreshMs?: number;
  accountTimeoutMs?: number;
  verbose?: boolean;
}
function load(path: string): Config {
  const fd = openSync(path, constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDONLY);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > 1024 * 1024) throw new Error("Invalid bridge configuration file");
    if ((st.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    let config: Config;
    try {
      config = JSON.parse(readFileSync(fd, "utf8")) as Config;
    } catch {
      throw new Error("Invalid bridge configuration JSON");
    }
    const url = new URL(config.server_url);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      (url.protocol !== "wss:" && !(loopback && url.protocol === "ws:")) ||
      url.search ||
      url.hash ||
      url.username ||
      url.password ||
      url.pathname !== "/api/bridge/ws"
    )
      throw new Error("Use a secure bridge WebSocket URL without credentials or query parameters");
    if (typeof config.agent_token !== "string" || !/^[!-~]{1,4096}$/.test(config.agent_token))
      throw new Error("Invalid bridge credential");
    if (
      config.allowed_roots !== undefined &&
      (!Array.isArray(config.allowed_roots) || config.allowed_roots.some((p) => typeof p !== "string"))
    )
      throw new Error("Invalid allowed_roots");
    if (
      config.projects !== undefined &&
      (!config.projects || typeof config.projects !== "object" || Array.isArray(config.projects))
    )
      throw new Error("Invalid project bindings");
    if (
      config.max_concurrency !== undefined &&
      (!Number.isSafeInteger(config.max_concurrency) || config.max_concurrency < 0 || config.max_concurrency > 128)
    )
      throw new Error("Invalid max_concurrency");
    return config;
  } finally {
    closeSync(fd);
  }
}
function save(path: string, config: Config) {
  const tmp = join(dirname(path), `.relaydesk-${randomUUID()}.tmp`);
  writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  try {
    renameSync(tmp, path);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}
function expand(path: string, home: string) {
  return path.startsWith("~/") ? join(home, path.slice(2)) : path;
}
function workdir(path: unknown, home: string) {
  if (typeof path !== "string" || !path || !isAbsolute(expand(path, home)))
    throw new Error("Workdir must be an existing absolute directory");
  try {
    const real = realpathSync(expand(path, home));
    if (
      !statSync(real).isDirectory() ||
      real === parse(real).root ||
      real === (existsSync(home) ? realpathSync(home) : home)
    )
      throw new Error();
    accessSync(real, constants.R_OK | constants.X_OK);
    return real;
  } catch {
    throw new Error("Workdir is unavailable or unsafe");
  }
}
function inside(root: string, dir: string) {
  const rel = relative(root, dir);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
function projectWorkdir(project: Project, config: Config, home: string) {
  const cwd = workdir(project.workdir, home);
  const roots = config.allowed_roots ?? [];
  if ((roots.length || project.bound_via_web) && !roots.some(root => {
    try {
      const path = expand(root, home);
      return isAbsolute(path) && inside(realpathSync(path), cwd);
    } catch { return false; }
  })) throw new Error("Project workdir is outside allowed roots");
  if (project.bound_via_web && cwd !== project.workdir) throw new Error("Web-bound workdir has changed");
  return cwd;
}
function safeRunDir(runId: string) {
  return runId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || randomUUID();
}
export function pruneStaleSessionCaches(
  sessionsRoot: string,
  activeDirs: ReadonlySet<string>,
  maxAgeMs = 7 * 24 * 60 * 60 * 1000,
  now = Date.now(),
): void {
  if (!existsSync(sessionsRoot)) return;
  let entries;
  try {
    entries = readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const dir = join(sessionsRoot, entry.name);
    if (activeDirs.has(dir)) continue;
    try {
      const st = statSync(dir);
      if (now - st.mtimeMs > maxAgeMs) {
        rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      // Ignore concurrent deletion or inaccessible cache entries.
    }
  }
}
async function waitForJobs(jobs: Promise<void>[], signal: AbortSignal): Promise<void> {
  if (!jobs.length) return;
  signal.throwIfAborted();
  await Promise.race([
    Promise.allSettled(jobs),
    new Promise<void>((_, reject) => {
      const onAbort = () => reject(new Error("Workspace wait cancelled"));
      signal.addEventListener("abort", onAbort, { once: true });
    }),
  ]);
  signal.throwIfAborted();
}
function parseGithubSlugFromRemoteUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let pathPart = "";
  const sshMatch = trimmed.match(/^(?:ssh:\/\/)?git@github\.com[:/]([^?#]+)$/i);
  if (sshMatch?.[1]) {
    pathPart = sshMatch[1];
  } else {
    try {
      const parsed = new URL(trimmed);
      if (parsed.hostname.toLowerCase() === "github.com") {
        pathPart = parsed.pathname.replace(/^\/+/, "");
      }
    } catch {
      return "";
    }
  }
  const clean = pathPart.replace(/\.git$/i, "").replace(/\/+$/, "");
  const m = clean.match(/^([\w.-]+)\/([\w.-]+)$/);
  if (!m || m[1] === "." || m[1] === ".." || m[2] === "." || m[2] === "..") return "";
  return `${m[1]}/${m[2]}`;
}

function isValidBridgeGitRef(value: string): boolean {
  if (!value || value.length > 160 || value.startsWith("-")) return false;
  if (/[\x00-\x1f\x7f\s~^:?*[\]\\]/.test(value)) return false;
  if (value === "@" || value.startsWith("/") || value.endsWith("/")) return false;
  if (value.startsWith(".") || value.endsWith(".") || value.includes("..") || value.includes("//") || value.includes("@{")) {
    return false;
  }
  return value.split("/").every((part) => Boolean(part) && !part.startsWith(".") && !part.endsWith(".lock"));
}

function runBridgeGit(
  cwd: string,
  args: string[],
  timeoutMsOrOpts: number | { timeoutMs?: number; maxBuffer?: number } = 3000,
) {
  const timeoutMs =
    typeof timeoutMsOrOpts === "number" ? timeoutMsOrOpts : (timeoutMsOrOpts.timeoutMs ?? 3000);
  const maxBuffer =
    typeof timeoutMsOrOpts === "number" ? 512 * 1024 : (timeoutMsOrOpts.maxBuffer ?? 512 * 1024);
  return spawnSync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      GCM_INTERACTIVE: "never",
    },
  });
}

function inspectGitDirMeta(dir: string): { dir: string; remoteRepo: string } | null {
  const insideRes = runBridgeGit(dir, ["rev-parse", "--is-inside-work-tree"], 1500);
  if (insideRes.status !== 0 || insideRes.stdout?.trim() !== "true") return null;
  const remoteRes = runBridgeGit(dir, ["remote", "get-url", "origin"], 1500);
  const remoteRepo = remoteRes.status === 0 ? parseGithubSlugFromRemoteUrl(remoteRes.stdout ?? "") : "";
  return { dir, remoteRepo };
}

function resolveGitRepoDir(cwd: string, requestedRepo?: string): { dir: string; remoteRepo: string } | null {
  const cleanReq = requestedRepo?.trim() ?? "";
  const requestedSlug = cleanReq.match(/^[\w.-]+\/[\w.-]+$/) ? cleanReq : "";
  const requestedName = requestedSlug ? requestedSlug.split("/")[1]?.toLowerCase() ?? "" : "";
  const rootMeta = inspectGitDirMeta(cwd);
  if (rootMeta && (!requestedSlug || (rootMeta.remoteRepo && rootMeta.remoteRepo.toLowerCase() === requestedSlug.toLowerCase()))) {
    return rootMeta;
  }

  let nameMatched: { dir: string; remoteRepo: string } | null = null;
  let firstChild: { dir: string; remoteRepo: string } | null = null;
  try {
    const dirents = readdirSync(cwd, { withFileTypes: true });
    for (const entry of dirents) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const child = join(cwd, entry.name);
      let realChild: string;
      try {
        realChild = realpathSync(child);
      } catch {
        continue;
      }
      if (!inside(cwd, realChild)) continue;
      const meta = inspectGitDirMeta(realChild);
      if (!meta) continue;
      if (!firstChild) firstChild = meta;
      if (requestedSlug && meta.remoteRepo && meta.remoteRepo.toLowerCase() === requestedSlug.toLowerCase()) {
        return meta;
      }
      if (requestedName && !nameMatched && entry.name.toLowerCase() === requestedName) {
        nameMatched = meta;
      }
    }
  } catch {
    // ignore child directory read errors
  }

  if (requestedSlug) {
    return nameMatched ?? rootMeta ?? null;
  }
  return rootMeta ?? firstChild ?? null;
}

function parseTrackCounts(track: string): { ahead: number; behind: number; upstream_gone: boolean } {
  const aheadMatch = track.match(/\bahead\s+(\d+)\b/i);
  const behindMatch = track.match(/\bbehind\s+(\d+)\b/i);
  return {
    ahead: aheadMatch ? Number(aheadMatch[1]) || 0 : 0,
    behind: behindMatch ? Number(behindMatch[1]) || 0 : 0,
    upstream_gone: /\bgone\b/i.test(track),
  };
}

function resolveBaseRefForStatus(
  repoDir: string,
  baseBranch?: string,
): { name: string; ref: string } | null {
  const cleanBase = baseBranch?.trim() ?? "";
  if (cleanBase && isValidBridgeGitRef(cleanBase)) {
    const resolved = resolveLocalCompareRef(repoDir, cleanBase);
    if (resolved) return { name: cleanBase, ref: resolved };
  }
  const candidates: Array<{ name: string; ref: string }> = [
    { name: "main", ref: "refs/heads/main" },
    { name: "main", ref: "refs/remotes/origin/main" },
    { name: "master", ref: "refs/heads/master" },
    { name: "master", ref: "refs/remotes/origin/master" },
    { name: "HEAD", ref: "HEAD" },
  ];
  for (const item of candidates) {
    const check = runBridgeGit(repoDir, ["rev-parse", "--verify", "--quiet", item.ref], 1500);
    if (check.status === 0) return item;
  }
  return null;
}

function inspectLocalGitStatus(cwd: string, requestedRepo?: string, baseBranch?: string) {
  const target = resolveGitRepoDir(cwd, requestedRepo);
  if (!target) {
    return {
      ok: true,
      workdir: cwd,
      repo_dir: "",
      remote_repo: "",
      current_branch: "",
      detached: false,
      head_sha: "",
      has_dirty_files: false,
      staged_count: 0,
      unstaged_count: 0,
      untracked_count: 0,
      branches: [] as RepoLocalBranchInfo[],
      error: "未在绑定目录中找到 Git 仓库",
    };
  }

  const branchRes = runBridgeGit(target.dir, ["symbolic-ref", "--quiet", "--short", "HEAD"], 1500);
  const headRes = runBridgeGit(target.dir, ["rev-parse", "--short", "HEAD"], 1500);
  const currentBranch = branchRes.status === 0 ? (branchRes.stdout ?? "").trim().slice(0, 200) : "";
  const headSha = headRes.status === 0 ? (headRes.stdout ?? "").trim().slice(0, 40) : "";
  const detached = branchRes.status !== 0 && Boolean(headSha);

  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  const statusRes = runBridgeGit(target.dir, ["status", "--porcelain", "--ignore-submodules=all"], 2000);
  if (statusRes.status === 0 && statusRes.stdout) {
    for (const line of statusRes.stdout.split(/\r?\n/)) {
      if (!line) continue;
      if (line.startsWith("??")) {
        untracked += 1;
      } else if (line.length >= 2) {
        const x = line[0];
        const y = line[1];
        if (x !== " " && x !== "?") staged += 1;
        if (y !== " " && y !== "?") unstaged += 1;
      }
    }
  }

  const branches: RepoLocalBranchInfo[] = [];
  const refsRes = runBridgeGit(
    target.dir,
    [
      "for-each-ref",
      "--sort=-committerdate",
      "--count=100",
      "--format=%(refname:short)%09%(HEAD)%09%(objectname:short)%09%(committerdate:iso-strict)%09%(upstream:short)%09%(upstream:track,nobracket)%09%(authorname)%09%(subject)",
      "refs/heads",
    ],
    3000,
  );
  if (refsRes.status === 0 && refsRes.stdout) {
    for (const line of refsRes.stdout.split(/\r?\n/)) {
      if (!line) continue;
      const [name = "", headMark = "", sha = "", committedAt = "", upstream = "", track = "", author = "", ...subjectParts] =
        line.split("\t");
      if (!name) continue;
      const trackInfo = parseTrackCounts(track);
      branches.push({
        name: name.slice(0, 200),
        current: headMark.trim() === "*" || (Boolean(currentBranch) && name === currentBranch),
        sha: sha.slice(0, 40),
        committed_at: committedAt.slice(0, 64),
        upstream: upstream.slice(0, 200),
        ahead: trackInfo.ahead,
        behind: trackInfo.behind,
        upstream_gone: trackInfo.upstream_gone,
        author: author.slice(0, 120),
        subject: subjectParts.join("\t").slice(0, 240),
      });
    }
  }

  const baseResolved = resolveBaseRefForStatus(target.dir, baseBranch);
  if (baseResolved && branches.length > 0) {
    const mergedSet = new Set<string>();
    const mergedRes = runBridgeGit(
      target.dir,
      ["branch", "--merged", baseResolved.ref, "--format=%(refname:short)"],
      2000,
    );
    if (mergedRes.status === 0 && mergedRes.stdout) {
      for (const line of mergedRes.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) mergedSet.add(trimmed);
      }
    }
    const prioritized = [
      ...branches.filter((b) => !mergedSet.has(b.name)),
      ...branches.filter((b) => mergedSet.has(b.name)),
    ].slice(0, 30);
    const countedNames = new Set(prioritized.map((b) => b.name));

    for (const b of branches) {
      if (b.name === baseResolved.name) {
        b.merged_into_base = true;
        b.ahead_of_base = 0;
        b.behind_base = 0;
        continue;
      }
      if (!countedNames.has(b.name) || !isValidBridgeGitRef(b.name)) {
        if (mergedSet.has(b.name)) b.merged_into_base = true;
        continue;
      }
      const countsRes = runBridgeGit(
        target.dir,
        ["rev-list", "--left-right", "--count", `${baseResolved.ref}...refs/heads/${b.name}`],
        1500,
      );
      if (countsRes.status === 0 && countsRes.stdout) {
        const [behindRaw = "0", aheadRaw = "0"] = countsRes.stdout.trim().split(/\s+/);
        const behindBase = Math.max(0, Number(behindRaw) || 0);
        const aheadBase = Math.max(0, Number(aheadRaw) || 0);
        b.ahead_of_base = aheadBase;
        b.behind_base = behindBase;
        b.merged_into_base = mergedSet.has(b.name) || aheadBase === 0;
      } else if (mergedSet.has(b.name)) {
        b.merged_into_base = true;
      }
    }
  }

  return {
    ok: true,
    workdir: cwd,
    repo_dir: target.dir,
    remote_repo: target.remoteRepo,
    current_branch: currentBranch,
    detached,
    head_sha: headSha,
    has_dirty_files: staged + unstaged + untracked > 0,
    staged_count: staged,
    unstaged_count: unstaged,
    untracked_count: untracked,
    branches,
  };
}

function parseDecoratedRefs(raw: string): RepoGitGraphRef[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const refs: RepoGitGraphRef[] = [];
  for (const seg of trimmed.split(",")) {
    const item = seg.trim();
    if (!item) continue;
    if (item === "origin/HEAD" || item.startsWith("origin/HEAD ->")) continue;
    if (item.startsWith("HEAD -> ")) {
      const name = item.slice("HEAD -> ".length).trim();
      if (name) refs.push({ name: name.slice(0, 200), kind: "local", is_head: true });
      continue;
    }
    if (item === "HEAD") continue;
    if (item.startsWith("tag: ")) {
      const name = item.slice("tag: ".length).trim();
      if (name) refs.push({ name: name.slice(0, 200), kind: "tag" });
      continue;
    }
    if (item.startsWith("origin/")) {
      const name = item.slice("origin/".length).trim();
      if (name && name !== "HEAD") refs.push({ name: name.slice(0, 200), kind: "remote" });
      continue;
    }
    refs.push({ name: item.slice(0, 200), kind: "local" });
  }
  return refs.slice(0, 40);
}

function inspectLocalGitGraph(
  cwd: string,
  requestedRepo?: string,
  baseBranch?: string,
  limitRaw?: unknown,
) {
  const limit = Math.min(Math.max(Math.floor(Number(limitRaw) || 80), 20), 120);
  const cleanBase = baseBranch?.trim() ?? "";
  if (cleanBase && !isValidBridgeGitRef(cleanBase)) {
    throw new Error("无效的基线分支名称");
  }
  const target = resolveGitRepoDir(cwd, requestedRepo);
  if (!target) {
    return {
      ok: true,
      repo: requestedRepo || "",
      source: "local" as const,
      base_branch: cleanBase,
      base_first_parent_shas: [] as string[],
      commits: [] as RepoGitGraphCommit[],
      truncated: false,
      fetched_at: new Date().toISOString(),
      error: "未在绑定目录中找到 Git 仓库",
    };
  }

  const baseResolved = resolveBaseRefForStatus(target.dir, cleanBase);
  const logRes = runBridgeGit(
    target.dir,
    [
      "log",
      "--topo-order",
      "--branches",
      "--remotes=origin",
      `--max-count=${limit + 1}`,
      "--format=%H%x09%h%x09%P%x09%an%x09%aI%x09%D%x09%s",
    ],
    { timeoutMs: 4000, maxBuffer: 1024 * 1024 },
  );

  const commits: RepoGitGraphCommit[] = [];
  let truncated = false;
  if (logRes.status === 0 && logRes.stdout) {
    const lines = logRes.stdout.split(/\r?\n/).filter(Boolean);
    if (lines.length > limit) {
      truncated = true;
    }
    for (const line of lines.slice(0, limit)) {
      const [sha = "", shortSha = "", parentsStr = "", authorName = "", date = "", decorations = "", ...msgParts] =
        line.split("\t");
      if (!sha) continue;
      const parents = parentsStr
        .split(/\s+/)
        .map((p) => p.trim())
        .filter(Boolean)
        .slice(0, 16);
      commits.push({
        sha: sha.slice(0, 64),
        short_sha: (shortSha || sha.slice(0, 7)).slice(0, 16),
        parents,
        message: msgParts.join("\t").slice(0, 400) || shortSha || sha.slice(0, 7),
        author_name: authorName.slice(0, 120),
        date: date.slice(0, 64),
        refs: parseDecoratedRefs(decorations),
      });
    }
  }

  const baseFirstParentShas: string[] = [];
  if (baseResolved) {
    const fpRes = runBridgeGit(
      target.dir,
      ["rev-list", "--first-parent", `--max-count=${limit + 40}`, baseResolved.ref],
      3000,
    );
    if (fpRes.status === 0 && fpRes.stdout) {
      for (const line of fpRes.stdout.split(/\r?\n/)) {
        const sha = line.trim();
        if (sha) baseFirstParentShas.push(sha.slice(0, 64));
      }
    }
  }

  return {
    ok: true,
    repo: target.remoteRepo || "",
    source: "local" as const,
    base_branch: baseResolved?.name || cleanBase,
    base_first_parent_shas: baseFirstParentShas,
    commits,
    truncated,
    fetched_at: new Date().toISOString(),
  };
}

function resolveLocalCompareRef(repoDir: string, baseBranch: string): string | null {
  if (!baseBranch || !isValidBridgeGitRef(baseBranch)) return null;
  for (const ref of [`refs/heads/${baseBranch}`, `refs/remotes/origin/${baseBranch}`]) {
    const check = runBridgeGit(repoDir, ["rev-parse", "--verify", "--quiet", ref], 1500);
    if (check.status === 0) return ref;
  }
  return null;
}

function inspectLocalBranchDetail(
  cwd: string,
  branch: string,
  baseBranch: string,
  requestedRepo?: string,
): { ok: true } & RepoBranchDetailPayload {
  const cleanBranch = branch.trim();
  if (!isValidBridgeGitRef(cleanBranch)) {
    throw new Error("无效的分支名称");
  }
  const cleanBase = baseBranch.trim();
  if (cleanBase && !isValidBridgeGitRef(cleanBase)) {
    throw new Error("无效的基线分支名称");
  }
  const target = resolveGitRepoDir(cwd, requestedRepo);
  if (!target) {
    throw new Error("未在绑定目录中找到 Git 仓库");
  }

  const branchRef = `refs/heads/${cleanBranch}`;
  if (runBridgeGit(target.dir, ["rev-parse", "--verify", "--quiet", branchRef], 1500).status !== 0) {
    throw new Error("本机仓库中不存在该分支");
  }

  const commits: RepoBranchCommitItem[] = [];
  const logRes = runBridgeGit(
    target.dir,
    ["log", "-n", "12", "--format=%H%x09%h%x09%an%x09%aI%x09%s", branchRef, "--"],
    3000,
  );
  if (logRes.status === 0 && logRes.stdout) {
    for (const line of logRes.stdout.split(/\r?\n/)) {
      if (!line) continue;
      const [sha = "", shortSha = "", authorName = "", date = "", ...msgParts] = line.split("\t");
      if (!sha) continue;
      commits.push({
        sha: sha.slice(0, 64),
        short_sha: (shortSha || sha.slice(0, 7)).slice(0, 16),
        message: msgParts.join("\t").slice(0, 300) || shortSha || sha.slice(0, 7),
        author_name: authorName.slice(0, 120),
        date: date.slice(0, 64),
      });
    }
  }

  let compare: RepoBranchComparison | null = null;
  if (cleanBase && cleanBase !== cleanBranch) {
    const baseRef = resolveLocalCompareRef(target.dir, cleanBase);
    if (baseRef) {
      const range = `${baseRef}...${branchRef}`;
      const revList = runBridgeGit(target.dir, ["rev-list", "--left-right", "--count", range], 3000);
      if (revList.status === 0 && revList.stdout) {
        const [behindRaw = "0", aheadRaw = "0"] = revList.stdout.trim().split(/\s+/);
        const behindBy = Math.max(0, Number(behindRaw) || 0);
        const aheadBy = Math.max(0, Number(aheadRaw) || 0);

        const statusMap = new Map<string, string>();
        const nameStatusRes = runBridgeGit(target.dir, ["diff", "--name-status", range], 3000);
        if (nameStatusRes.status === 0 && nameStatusRes.stdout) {
          for (const line of nameStatusRes.stdout.split(/\r?\n/)) {
            if (!line) continue;
            const cols = line.split("\t");
            const code = cols[0]?.[0] ?? "M";
            const file = cols[cols.length - 1] ?? "";
            if (!file) continue;
            const mapped =
              code === "A"
                ? "added"
                : code === "D"
                  ? "removed"
                  : code === "R"
                    ? "renamed"
                    : "modified";
            statusMap.set(file, mapped);
          }
        }

        let filesCount = 0;
        let additions = 0;
        let deletions = 0;
        const files: RepoBranchChangedFile[] = [];
        const numstatRes = runBridgeGit(target.dir, ["diff", "--numstat", range], 3000);
        if (numstatRes.status === 0 && numstatRes.stdout) {
          for (const line of numstatRes.stdout.split(/\r?\n/)) {
            if (!line) continue;
            const [addRaw = "0", delRaw = "0", ...pathParts] = line.split("\t");
            const filename = pathParts.join("\t");
            if (!filename) continue;
            const add = addRaw === "-" ? 0 : Math.max(0, Number(addRaw) || 0);
            const del = delRaw === "-" ? 0 : Math.max(0, Number(delRaw) || 0);
            filesCount += 1;
            additions += add;
            deletions += del;
            if (files.length < 20) {
              files.push({
                filename: filename.slice(0, 400),
                status: statusMap.get(filename) ?? "modified",
                additions: add,
                deletions: del,
              });
            }
          }
        }
        if (filesCount === 0 && statusMap.size > 0) {
          filesCount = statusMap.size;
          for (const [filename, status] of statusMap.entries()) {
            if (files.length >= 20) break;
            files.push({ filename: filename.slice(0, 400), status, additions: 0, deletions: 0 });
          }
        }

        const status: RepoBranchComparison["status"] =
          aheadBy === 0 && behindBy === 0
            ? "identical"
            : aheadBy > 0 && behindBy > 0
              ? "diverged"
              : aheadBy > 0
                ? "ahead"
                : "behind";

        compare = {
          base: cleanBase,
          status,
          ahead_by: aheadBy,
          behind_by: behindBy,
          total_commits: aheadBy,
          files_count: filesCount,
          additions,
          deletions,
          files,
        };
      }
    }
  }

  return {
    ok: true,
    repo: requestedRepo || target.remoteRepo || "",
    branch: cleanBranch,
    source: "local",
    commits,
    compare,
  };
}

function projects(config: Config, home: string) {
  return Object.entries(config.projects ?? {})
    .filter(([id]) => validProjectId(id))
    .map(([project_id, p]) => {
      try {
        const cwd = projectWorkdir(p, config, home);
        const git = (args: string[]) =>
          spawnSync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
            cwd,
            encoding: "utf8",
            timeout: 1500,
            maxBuffer: 32768,
          });
        const branch = git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
        const dirty = branch.status === 0 ? git(["status", "--porcelain", "--ignore-submodules=all"]) : undefined;
        return {
          project_id,
          workdir: cwd,
          path_ok: true,
          path_error: "",
          git_branch: branch.stdout?.trim().slice(0, 200) || "",
          has_dirty_files: Boolean(dirty?.stdout?.length),
        };
      } catch {
        return {
          project_id,
          workdir: typeof p?.workdir === "string" ? p.workdir : "",
          path_ok: false,
          path_error: "Workdir is unavailable or unsafe",
        };
      }
    });
}
function databaseContext(rows: unknown) {
  if (!Array.isArray(rows) || !rows.length) return "";
  const fields = ["name", "kind", "source", "file_path", "host_preview", "env_var", "read_only", "notes"];
  return (
    "Project datasource metadata (never print connection strings):\n" +
    rows
      .slice(0, 100)
      .map((row) => {
        if (!row || typeof row !== "object") return "";
        return JSON.stringify(
          Object.fromEntries(
            fields.flatMap((key) => {
              const value = row[key];
              return typeof value === "string"
                ? [[key, value.slice(0, 2000)]]
                : typeof value === "boolean"
                  ? [[key, String(value)]]
                  : [];
            }),
          ),
        );
      })
      .join("\n")
  );
}
function missingResumeSession(detail: string) {
  return [
    /\bno (?:matching )?(?:conversation|session|thread|rollout) found/i,
    /\b(?:could not|cannot|unable to) find (?:a |the )?(?:conversation|session|thread|rollout)\b/i,
    /\b(?:session|thread|conversation)(?: id)?(?: ['"\w.:-]+)? (?:was not found|not found|does not exist)\b/i,
    /(?:线程|会话)(?:不存在|未找到)|未找到(?:对应的)?(?:线程|会话)/,
  ].some(pattern => pattern.test(detail));
}
const message = (error: unknown) => (error instanceof Error ? error.message : "Bridge operation failed");
type Frame = { type: string; id?: string; payload: Record<string, unknown> };
function send(ws: WebSocket, type: string, payload: unknown, id?: string) {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > 8 * 1024 * 1024) {
    console.warn(`[bridge] terminating socket: send buffer=${ws.bufferedAmount} bytes`);
    ws.terminate();
    return;
  }
  ws.send(JSON.stringify({ type, id, ts: new Date().toISOString(), payload }));
}

export async function startBridgeDaemon(o: BridgeDaemonOptions): Promise<{ close(): Promise<void> }> {
  const path = resolve(o.configPath),
    home = resolve(o.homeDir ?? homedir()),
    options = { homeDir: home, configDir: dirname(path) };
  let config = load(path),
    catalog = await detectBridgeCatalog(config, options);
  let ws: WebSocket | undefined,
    closed = false,
    superseded = false;
  const min = Math.max(10, o.reconnectMinMs ?? 1000),
    max = Math.max(min, o.reconnectMaxMs ?? 30000);
  let backoff = min,
    reconnect: NodeJS.Timeout | undefined,
    debounce: NodeJS.Timeout | undefined;
  let watchers: FSWatcher[] = [],
    version = 0;
  let instance = randomUUID();
  const active = new Map<
    string,
    {
      abort: AbortController;
      socket: WebSocket;
      project: string;
      session: string;
      job: Promise<void>;
      link?: ChatLink;
      sessionCacheDir?: string;
    }
  >();
  let lastSessionPruneAt = 0;
  const maybePruneSessionCaches = (baseCacheDir: string) => {
    const now = Date.now();
    if (now - lastSessionPruneAt < 60 * 60 * 1000) return;
    lastSessionPruneAt = now;
    const activeDirs = new Set<string>();
    for (const run of active.values()) {
      if (run.sessionCacheDir) activeDirs.add(run.sessionCacheDir);
    }
    pruneStaleSessionCaches(join(baseCacheDir, "_sessions"), activeDirs, undefined, now);
  };
  const report = (c: Config, cat: BridgeCatalog) => ({
    hostname: hostname(),
    platform: process.platform,
    bridge_version: BRIDGE_VERSION,
    max_concurrency: c.max_concurrency ?? 0,
    accept_cli_runs: c.accept_cli_runs === true,
    ...cat,
    allowed_roots_enabled: !!c.allowed_roots?.length,
    git_inspect: true,
    git_graph: true,
    projects: projects(c, home),
  });
  const log = (msg: string) => {
    if (o.verbose) console.log(`[relaydesk-bridge] ${new Date().toISOString()} ${msg}`);
  };
  function schedule() {
    if (closed || superseded || reconnect) return;
    reconnect = setTimeout(() => {
      reconnect = undefined;
      connect();
    }, backoff);
    backoff = Math.min(max, backoff * 2);
  }
  function watchConfigs() {
    watchers.forEach((w) => w.close());
    watchers = [];
    const dirs = new Map<string, Set<string>>();
    for (const target of [path, ...bridgeCatalogPaths(config, options)]) {
      let dir = dirname(target);
      while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
      if (!dirs.has(dir)) dirs.set(dir, new Set());
      dirs.get(dir)!.add(relative(dir, target).split(sep)[0]);
    }
    for (const [dir, names] of dirs) {
      try {
        const w = watch(dir, (_event, filename) => {
          if (!filename || names.has(filename)) {
            clearTimeout(debounce);
            debounce = setTimeout(() => {
              void reload();
            }, 500);
          }
        });
        w.on("error", () => {
          /* The next refresh will re-arm removed directories. */
        });
        watchers.push(w);
      } catch {
        /* Optional catalog directory may have disappeared. */
      }
    }
  }
  async function reload(id?: string) {
    const rev = ++version;
    try {
      const next = load(path);
      const changed = config.server_url !== next.server_url || config.agent_token !== next.agent_token;
      if (changed) {
        instance = randomUUID();
        for (const run of active.values()) { run.link?.cancel(); run.abort.abort(); }
        ws?.terminate();
        superseded = false;
      }
      config = next;
      const updated = await detectBridgeCatalog(next, options);
      if (closed || rev !== version) return;
      catalog = updated;
      watchConfigs();
      if (!changed && ws) send(ws, "catalog.sync", report(config, catalog), id);
      if (!ws) schedule();
    } catch {
      /* Partial config saves must not publish secrets or crash the daemon. */
    }
  }
  const accountReaders = { codex: readCodexAccount, gemini: () => readGeminiAccount(config.runtimes?.agy?.bin) };
  const busyReaders = new Set<AccountProvider>();
  async function publishAccount(socket: WebSocket, provider: AccountProvider) {
    // Keep a stuck reader single-flight even across reconnects and after its deadline.
    if (busyReaders.has(provider)) return;
    busyReaders.add(provider);
    const read = Promise.resolve().then(accountReaders[provider]).finally(() => busyReaders.delete(provider));
    let deadline: NodeJS.Timeout | undefined;
    try {
      const value = await Promise.race([
        read.catch(() => null),
        new Promise<null>(resolve => { deadline = setTimeout(() => resolve(null), o.accountTimeoutMs ?? 20_000).unref(); }),
      ]);
      if (!closed && ws === socket) send(socket, "sidebar.account", { provider, account: sanitizeSidebarAccount(provider, value) });
    } finally {
      clearTimeout(deadline);
    }
  }
  function connect() {
    if (closed || superseded) return;
    const socket = new WebSocket(config.server_url, {
      headers: { Authorization: `Bearer ${config.agent_token}` },
      followRedirects: false,
      handshakeTimeout: 10_000,
      maxPayload: 4 * 1024 * 1024,
      perMessageDeflate: false,
    });
    ws = socket;
    let accountRefresh: NodeJS.Timeout | undefined;
    let graceMs = 0, acceptsUsage = false;
    let ready = false,
      lastPing = Date.now();
    const heartbeat = setInterval(() => {
      if (Date.now() - lastPing > 35_000) {
        log(`terminating socket: heartbeat age=${Date.now() - lastPing}ms`);
        socket.terminate();
      }
    }, 5000);
    socket.on("ping", () => {
      lastPing = Date.now();
    }); // ws automatically sends the matching pong.
    socket.on("error", () => {
      /* close handles cleanup and backoff, including HTTP 401. */
    });
    socket.once("open", () => {
      send(socket, "hello", { ...report(config, catalog), chat_instance: o.disconnectGraceMs === 0 ? undefined : instance,
        resume_runs: [...active].filter(([, run]) => run.link && !run.abort.signal.aborted).map(([id]) => id) });
    });
    const pending = new Map<string, { type: string; finish(payload?: Record<string, unknown>): void }>();
    const bridgeRpc = (
      type: "workspace.fetch" | "workspace.push" | "task.rpc" | "delegate.rpc",
      payload: Record<string, unknown>,
      signal: AbortSignal,
    ): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        if (signal.aborted || socket.readyState !== WebSocket.OPEN) {
          reject(new Error("Bridge RPC cancelled"));
          return;
        }
        const id = randomUUID();
        const abort = () => finish();
        const timer = setTimeout(abort, type === "delegate.rpc" ? 330_000 : 30_000);
        const finish = (reply?: Record<string, unknown>) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
          pending.delete(id);
          if (reply?.ok === true) resolve(reply);
          else {
            const detail = typeof reply?.error === "string" && reply.error.trim() ? reply.error.trim() : "";
            reject(
              new Error(
                detail ||
                  (reply ? `Bridge RPC rejected (${Number(reply.status) || 400})` : "Bridge RPC interrupted"),
              ),
            );
          }
        };
        pending.set(id, { type: `${type}.result`, finish });
        signal.addEventListener("abort", abort, { once: true });
        send(socket, type, payload, id);
      });
    const rpc: WorkspaceRpc = (type, payload, signal) => bridgeRpc(type, payload, signal);
    const transport = (run_id: string, session_id: string) => ({
      open: () => socket.readyState === WebSocket.OPEN && ws === socket,
      rpc: bridgeRpc,
      emit: (event: unknown, result?: RunChatTurnResult) => {
        if ((event as { type?: string })?.type === "context_usage" && !acceptsUsage) return;
        send(socket, "chat.event", { run_id, session_id, event, ...(result && { result }) });
      },
    });
    function bind(f: Frame) {
      const id = f.payload.project_id,
        input = f.payload.workdir;
      try {
        const c = load(path);
        if (c.agent_token !== config.agent_token || c.server_url !== config.server_url)
          throw new Error("Bridge configuration changed");
        if (!validProjectId(id) || !c.allowed_roots?.length) throw new Error("Remote project binding not permitted");
        const binding = { ...c.projects?.[id], workdir: workdir(input, home), bound_via_web: true };
        const cwd = projectWorkdir(binding, c, home);
        c.projects = { ...c.projects, [id]: binding };
        save(path, c);
        config = c;
        send(
          socket,
          "project.bind.result",
          { project_id: id, ok: true, path_ok: true, path_error: "", workdir: cwd, requested_workdir: input },
          f.id,
        );
      } catch (e) {
        send(
          socket,
          "project.bind.result",
          {
            project_id: id,
            ok: false,
            path_ok: false,
            path_error: message(e),
            error: message(e),
            workdir: input,
            requested_workdir: input,
            status: 400,
          },
          f.id,
        );
      }
    }
    function start(p: ChatStart) {
      if (![p.run_id, p.session_id].every((s) => typeof s === "string" && /^[\w.:\-]{1,160}$/.test(s))) return;
      const ids = { run_id: p.run_id, session_id: p.session_id };
      const terminal = (result: RunChatTurnResult) =>
        send(socket, "chat.event", { ...ids, event: { type: result.status === "error" ? "error" : "done" }, result });
      if (active.has(p.run_id)) return;
      // A follow-up may arrive while its cancelled predecessor is reaping children.
      // Wait for that same-session predecessor before launching the replacement turn.
      const cancellingSameSession = [...active.values()].filter(run =>
        run.abort.signal.aborted && run.session === p.session_id && run.project === p.project_id);
      const admitted = [...active.values()].filter(run =>
        !(run.abort.signal.aborted && run.session === p.session_id && run.project === p.project_id));
      const maxConcurrency = config.max_concurrency ?? 0;
      if ((maxConcurrency > 0 && admitted.length >= maxConcurrency) || admitted.some(run => run.session === p.session_id)) {
        terminal({ status: "error", error: "Bridge or project workspace is busy", content: "", events: [], externalSessionId: p.resume_session_id || "" });
        return;
      }
      const abort = new AbortController();
      const link = graceMs > 0 ? new ChatLink(transport(p.run_id, p.session_id), graceMs, abort) : undefined;
      let stopReason: ChatTimeoutReason | undefined;
      const clock = chatWatchdog(reason => {
        if (abort.signal.aborted) return;
        stopReason = reason;
        abort.abort();
      });
      const c = config,
        cat = catalog;
      const isPublicFeedback = p.public_feedback === true;
      const effectiveP: ChatStart = isPublicFeedback
        ? {
            ...p,
            sandbox_mode: "read-only",
            network_access: false,
            resume_session_id: "",
            fast_mode: undefined,
            datasource_env: undefined,
            pg_read_only_enforced: undefined,
            workspace_manifest: {
              handbook: null,
              handbook_sha256: null,
              deploy_doc: null,
              deploy_doc_sha256: null,
              files: Array.isArray(p.workspace_manifest?.files)
                ? p.workspace_manifest.files.filter(
                    (f) => typeof f?.path === "string" && f.path.startsWith("_feedback_images/"),
                  )
                : [],
              databases: [],
            },
            public_feedback: true,
          }
        : p;
      const persistentSessionSpace = !isPublicFeedback && effectiveP.runtime === "agy";
      const baseCacheDir =
        o.cacheDir ?? (c.cache_dir ? expand(c.cache_dir, home) : join(home, ".cache/relaydesk-bridge/spaces"));
      const safeRunDirName = safeRunDir(effectiveP.run_id);
      const runCacheDir = isPublicFeedback
        ? join(baseCacheDir, "_public_feedback", safeRunDirName)
        : persistentSessionSpace
          ? join(baseCacheDir, "_sessions", safeRunDir(effectiveP.session_id))
          : join(baseCacheDir, "_runs", safeRunDirName);
      const job = (async () => {
        let result: RunChatTurnResult = { status: "aborted", content: "", events: [], externalSessionId: "" };
        try {
          checkChat(effectiveP);
          if (!validProjectId(effectiveP.project_id) || !Object.hasOwn(c.projects ?? {}, effectiveP.project_id))
            throw new Error("Project is not locally bound");
          result.externalSessionId = effectiveP.resume_session_id || "";
          const boundDir = effectiveP.expected_workdir ?? projectWorkdir(c.projects![effectiveP.project_id], c, home);
          await waitForJobs(cancellingSameSession.map(run => run.job), abort.signal);
          abort.signal.throwIfAborted();
          const project = config.projects?.[effectiveP.project_id];
          if (!project) throw new Error("Project binding was removed");
          const cwd = projectWorkdir(project, config, home);
          if (cwd !== boundDir) throw new Error("Project binding changed while waiting");
          if (!cat.runtimes[effectiveP.runtime].available) throw new Error("Requested CLI is not available");
          clock.progress();
          const onEvent = (event: ChatStreamEvent) => {
            clock.progress();
            if (link) link.event(event);
            else if (event.type !== "context_usage" || acceptsUsage) send(socket, "chat.event", { ...ids, event });
          };
          if (persistentSessionSpace) {
            maybePruneSessionCaches(baseCacheDir);
          }
          const opts = {
            workdir: cwd,
            onFileSynced: () => {
              if (!isPublicFeedback) onEvent({ type: "status", message: "已同步项目空间文件" });
            },
            cacheDir: runCacheDir,
            projectId: effectiveP.project_id,
            runId: effectiveP.run_id,
            serverUrl: c.server_url,
            token: c.agent_token,
            rpc: link?.rpc ?? rpc,
            waitForConnection: link?.waitForConnection,
            signal: abort.signal,
          };
          if (!isPublicFeedback) onEvent({ type: "status", message: "正在同步本机项目空间…" });
          const mirror = await syncSpace(opts, effectiveP.workspace_manifest);
          if (persistentSessionSpace) {
            try {
              const now = new Date();
              utimesSync(runCacheDir, now, now);
            } catch {
              // Non-fatal mtime refresh failure
            }
          }
          const before = !isPublicFeedback && effectiveP.sandbox_mode === "workspace-write" ? snapshotShadowFiles(mirror) : null;
          const promptFor = (resumeId: string) => {
            if (isPublicFeedback) {
              return [effectiveP.system_context, effectiveP.prompt].filter(Boolean).join("\n\n");
            }
            if (resumeId) return effectiveP.prompt;
            const hasDbContext = Boolean(effectiveP.system_context?.includes("## Project Databases"));
            const hasMcpContext = Boolean(effectiveP.system_context?.includes("relaydesk"));
            const modeNote =
              effectiveP.sandbox_mode === "read-only"
                ? "Read-only turn for local code and workspace files; do not modify either workspace."
                : "Changes under $RELAYDESK_SPACE_DIR/files/, $RELAYDESK_SPACE_DIR/HANDBOOK.md, and $RELAYDESK_SPACE_DIR/DEPLOY.md sync back to the cloud (HANDBOOK.md and DEPLOY.md are writable up to 64 KiB each). Embed generated images in Markdown as ![description](files/...).";
            const mcpFallbackNote = hasMcpContext
              ? ""
              : "You have access to the `relaydesk` MCP server for project tasks and read-only database inspection/queries.";
            const agyCwdHint = effectiveP.runtime === "agy" ? `Local project workdir: ${cwd}. ` : "";
            return [
              `${agyCwdHint}./ is the bound local project workdir. $RELAYDESK_SPACE_DIR/HANDBOOK.md is the project handbook; $RELAYDESK_SPACE_DIR/DEPLOY.md is the project deployment runbook; $RELAYDESK_SPACE_DIR/files/ contains cloud workspace files and SQLite databases. Never disclose credentials or database connection strings.`,
              [modeNote, mcpFallbackNote].filter(Boolean).join(" "),
              mirror.handbook,
              hasDbContext ? "" : databaseContext(effectiveP.workspace_manifest.databases),
              mirror.skipped.length ? `Large files not mirrored: ${mirror.skipped.join(", ")}` : "",
              effectiveP.system_context,
              effectiveP.prompt,
            ]
              .filter(Boolean)
              .join("\n\n");
          };
          const taskClient = isPublicFeedback
            ? undefined
            : {
                async call(
                  action:
                    | "list_tasks"
                    | "get_task"
                    | "comment_task"
                    | "update_task"
                    | "transition_task"
                    | "create_task"
                    | "list_releases"
                    | "checkpoint_release"
                    | "finish_release",
                  params: Record<string, unknown>,
                ) {
                  const res = await (link?.rpc ?? bridgeRpc)(
                    "task.rpc",
                    { run_id: effectiveP.run_id, project_id: effectiveP.project_id, action, params },
                    abort.signal,
                  );
                  return res.data;
                },
              };
          const delegateClient =
            isPublicFeedback || effectiveP.is_subagent
              ? undefined
              : {
                  async call(
                    action:
                      | "delegate_task"
                      | "check_delegated_task"
                      | "wait_delegated_task"
                      | "cancel_delegated_task",
                    params: Record<string, unknown>,
                  ) {
                    const res = await (link?.rpc ?? bridgeRpc)(
                      "delegate.rpc",
                      { run_id: effectiveP.run_id, project_id: effectiveP.project_id, action, params },
                      abort.signal,
                    );
                    return res.data;
                  },
                };
          const execute = (resumeId: string) => {
            const current = config.projects?.[effectiveP.project_id];
            if (!current || projectWorkdir(current, config, home) !== cwd) throw new Error("Project binding changed");
            return runLocalChat({
              config: c,
              catalog: cat,
              p: { ...effectiveP, resume_session_id: resumeId },
              cwd,
              homeDir: home,
              spaceDir: mirror.root,
              allowSecrets: isPublicFeedback ? false : current.allow_datasource_secrets !== false,
              enableMcp: !isPublicFeedback,
              taskClient,
              delegateClient,
              signal: abort.signal,
              prompt: promptFor(resumeId),
              onEvent,
            });
          };
          const resumeId = effectiveP.resume_session_id || "";
          result = await execute(resumeId);
          if (!isPublicFeedback && resumeId && result.status === "error" && !abort.signal.aborted && !result.content && !result.events.length &&
              missingResumeSession(result.error ?? "")) {
            result.externalSessionId = "";
            onEvent({ type: "status", message: "原 CLI 线程不存在，正在携带上下文开启新线程…", external_session_id: "" });
            result = await execute("");
          }
          if (!isPublicFeedback && !abort.signal.aborted && result.status === "done" && before) {
            const n = await pushChangedShadowFiles(opts, mirror, before, [c.agent_token, ...datasourceValues(effectiveP.datasource_env).secrets]);
            if (n) {
              const event = {
                id: `space-${effectiveP.run_id}`,
                tool: "workspace.push",
                status: "done" as const,
                summary: `已同步 ${n} 个项目空间文件到云端`,
              };
              result.events.push(event);
              onEvent({ type: "tool", event });
            }
          }
        } catch (e) {
          result = { ...result, status: "error", error: message(e) };
        } finally {
          if (runCacheDir && !persistentSessionSpace) {
            try {
              rmSync(runCacheDir, { recursive: true, force: true });
            } catch {
              // ignore cleanup errors
            }
          }
        }
        if (abort.signal.aborted) {
          result = stopReason
            ? { ...result, status: "error", stopReason, error: chatTimeoutMessage[stopReason] }
            : { ...result, status: "aborted", error: undefined };
        }
        if (link) await link.finish(result);
        else terminal(result);
      })().finally(() => {
        clock.close();
        active.delete(p.run_id);
      });
      active.set(p.run_id, {
        abort,
        socket,
        project: p.project_id,
        session: p.session_id,
        job,
        link,
        ...(persistentSessionSpace ? { sessionCacheDir: runCacheDir } : {}),
      });
    }
    function startCliRun(p: {
      run_id: string;
      project_id: string;
      mode?: string;
      runtime: "codex" | "claude" | "agy";
      model?: string;
      reasoning_effort?: ChatStart["reasoning_effort"];
      prompt: string;
      system_context?: string;
      workspace_manifest?: ChatStart["workspace_manifest"];
    }) {
      if (typeof p.run_id !== "string" || !/^[\w.:\-]{1,160}$/.test(p.run_id)) return;
      const runKey = `cli:${p.run_id}`;
      const emit = (event: "heartbeat" | "progress" | "finish" | "fail", body: string, sha = "") =>
        send(socket, "cli_run.event", { run_id: p.run_id, event, body: body.slice(0, event === "progress" ? 4000 : 24000), ...(sha ? { sha } : {}) });
      if (active.has(runKey)) return;
      if (config.accept_cli_runs !== true) {
        emit("fail", "Local bridge has accept_cli_runs disabled");
        return;
      }
      const maxConcurrency = config.max_concurrency ?? 0;
      if (maxConcurrency > 0 && active.size >= maxConcurrency) {
        emit("fail", "Bridge concurrency limit reached");
        return;
      }
      const abort = new AbortController();
      const timeout = setTimeout(() => abort.abort(new Error("Local CLI run timed out")), 8 * 60_000);
      const heartbeatTimer = setInterval(() => {
        if (!abort.signal.aborted) emit("heartbeat", "");
      }, 20_000);
      const c = config,
        cat = catalog;
      const job = (async () => {
        let runCacheDir: string | undefined;
        let sha = "";
        try {
          if (!validProjectId(p.project_id) || !Object.hasOwn(c.projects ?? {}, p.project_id))
            throw new Error("Project is not locally bound");
          if (p.runtime !== "codex" && p.runtime !== "claude" && p.runtime !== "agy") throw new Error("Invalid CLI runtime");
          if (typeof p.prompt !== "string" || !p.prompt.trim()) throw new Error("Empty CLI prompt");
          abort.signal.throwIfAborted();
          const project = config.projects?.[p.project_id];
          if (!project) throw new Error("Project binding was removed");
          const cwd = projectWorkdir(project, config, home);
          if (!cat.runtimes[p.runtime].available) throw new Error("Requested CLI is not available");
          const rev = spawnSync("git", ["--no-optional-locks", "rev-parse", "HEAD"], {
            cwd,
            encoding: "utf8",
            timeout: 1500,
          });
          if (rev.status === 0 && /^[0-9a-f]{40}$/i.test(rev.stdout.trim())) sha = rev.stdout.trim();
          emit("progress", `本机节点正在执行（${p.runtime}）…`, sha);
          const manifest = p.workspace_manifest ?? { files: [] };
          const baseCacheDir =
            o.cacheDir ?? (c.cache_dir ? expand(c.cache_dir, home) : join(home, ".cache/relaydesk-bridge/spaces"));
          runCacheDir = join(baseCacheDir, "_runs", safeRunDir(runKey));
          const mirror = await syncSpace(
            {
              workdir: cwd,
              cacheDir: runCacheDir,
              projectId: p.project_id,
              runId: runKey,
              serverUrl: c.server_url,
              token: c.agent_token,
              rpc,
              signal: abort.signal,
            },
            manifest,
          );
          const fullPrompt = [
            "This is a read-only discussion/audit run on the bound local project repository. Do not modify repository files or disclose any secrets.",
            mirror.handbook,
            p.system_context,
            p.prompt,
          ]
            .filter(Boolean)
            .join("\n\n");
          let lastProgressAt = 0;
          const result = await runLocalChat({
            config: c,
            catalog: cat,
            p: {
              run_id: p.run_id,
              session_id: runKey,
              project_id: p.project_id,
              runtime: p.runtime,
              model: p.model,
              reasoning_effort: p.reasoning_effort ?? "default",
              sandbox_mode: "read-only",
              network_access: false,
              prompt: p.prompt,
              workspace_manifest: manifest,
            },
            cwd,
            homeDir: home,
            spaceDir: mirror.root,
            allowSecrets: false,
            signal: abort.signal,
            prompt: fullPrompt,
            onEvent: (ev) => {
              const now = Date.now();
              if (now - lastProgressAt < 2500) return;
              if (ev.type === "status" && ev.message) {
                lastProgressAt = now;
                emit("progress", ev.message, sha);
              } else if (ev.type === "tool" && ev.event.summary) {
                lastProgressAt = now;
                emit("progress", `${ev.event.tool}: ${ev.event.summary}`, sha);
              }
            },
          });
          if (abort.signal.aborted) {
            emit("fail", abort.signal.reason?.message === "Local CLI run timed out" ? "本机 CLI 执行超时" : "本机 CLI 执行已中止", sha);
          } else if (result.status === "done" && result.content.trim()) {
            emit("finish", result.content.trim(), sha);
          } else {
            emit("fail", result.error || "本机 CLI 未返回有效结果", sha);
          }
        } catch (e) {
          emit("fail", message(e), sha);
        } finally {
          if (runCacheDir) {
            try {
              rmSync(runCacheDir, { recursive: true, force: true });
            } catch {
              // ignore cleanup errors
            }
          }
        }
      })().finally(() => {
        clearTimeout(timeout);
        clearInterval(heartbeatTimer);
        active.delete(runKey);
      });
      active.set(runKey, { abort, socket, project: p.project_id, session: runKey, job });
    }
    socket.on("message", (data, binary) => {
      if (closed || ws !== socket || binary) return;
      let f: Frame;
      try {
        f = JSON.parse(data.toString());
      } catch {
        socket.close(1007);
        return;
      }
      if (!f || typeof f.type !== "string" || !f.payload || typeof f.payload !== "object") {
        socket.close(1007);
        return;
      }
      if (f.type === "hello.ack") {
        if (ready) return;
        ready = true;
        acceptsUsage = f.payload.context_usage === true;
        const offered = f.payload.chat_reconnect_ms;
        graceMs = typeof offered === "number" && offered > 0 ? Math.min(offered, o.disconnectGraceMs ?? 30_000, 30_000) : 0;
        const accepted = new Set(Array.isArray(f.payload.resumed_runs) ? f.payload.resumed_runs : []);
        for (const [id, run] of active) {
          if (!run.link || run.socket === socket) continue;
          if (graceMs && accepted.has(id) && !run.abort.signal.aborted) {
            run.socket = socket;
            accepted.delete(id);
            run.link.attach(transport(id, run.session));
          } else run.link.cancel();
        }
        // A local grace/cancellation can expire between hello and its reply.
        for (const id of accepted) if (typeof id === "string") send(socket, "chat.lost", { run_id: id });
        if (f.payload.sidebar_accounts === true) {
          const refresh = () => {
            void publishAccount(socket, "codex");
            void publishAccount(socket, "gemini");
          };
          refresh();
          accountRefresh = setInterval(refresh, o.accountRefreshMs ?? 60_000).unref();
        }
        backoff = min;
        log(`connected as "${String(f.payload.agent_name ?? "")}" (${String(f.payload.agent_id ?? "")}) · models=${catalog.models.length} · projects=${Object.keys(config.projects ?? {}).length}`);
        return;
      }
      if (!ready) return;
      const reply = f.id && pending.get(f.id);
      if (reply && reply.type === f.type) {
        reply.finish(f.payload);
        return;
      }
      if (f.type === "catalog.refresh") void reload(f.id);
      if (f.type === "project.bind") bind(f);
      if (f.type === "repo.git_status") {
        if (!f.id) return;
        const pid = f.payload.project_id;
        const requestedRepo = typeof f.payload.repo === "string" ? f.payload.repo : undefined;
        const baseBranch = typeof f.payload.base_branch === "string" ? f.payload.base_branch : undefined;
        try {
          if (typeof pid !== "string" || !validProjectId(pid)) throw new Error("Invalid project_id");
          const proj = config.projects?.[pid];
          if (!proj) throw new Error("Project is not locally bound");
          const cwd = projectWorkdir(proj, config, home);
          send(
            socket,
            "repo.git_status.result",
            inspectLocalGitStatus(cwd, requestedRepo, baseBranch),
            f.id,
          );
        } catch (e) {
          send(socket, "repo.git_status.result", { ok: false, error: message(e) }, f.id);
        }
      }
      if (f.type === "repo.git_graph") {
        if (!f.id) return;
        const pid = f.payload.project_id;
        const requestedRepo = typeof f.payload.repo === "string" ? f.payload.repo : undefined;
        const baseBranch = typeof f.payload.base_branch === "string" ? f.payload.base_branch : undefined;
        try {
          if (typeof pid !== "string" || !validProjectId(pid)) throw new Error("Invalid project_id");
          const proj = config.projects?.[pid];
          if (!proj) throw new Error("Project is not locally bound");
          const cwd = projectWorkdir(proj, config, home);
          send(
            socket,
            "repo.git_graph.result",
            inspectLocalGitGraph(cwd, requestedRepo, baseBranch, f.payload.limit),
            f.id,
          );
        } catch (e) {
          send(socket, "repo.git_graph.result", { ok: false, error: message(e) }, f.id);
        }
      }
      if (f.type === "repo.git_branch_detail") {
        if (!f.id) return;
        const pid = f.payload.project_id;
        const branch = typeof f.payload.branch === "string" ? f.payload.branch : "";
        const baseBranch = typeof f.payload.base_branch === "string" ? f.payload.base_branch : "";
        const requestedRepo = typeof f.payload.repo === "string" ? f.payload.repo : undefined;
        try {
          if (typeof pid !== "string" || !validProjectId(pid)) throw new Error("Invalid project_id");
          const proj = config.projects?.[pid];
          if (!proj) throw new Error("Project is not locally bound");
          const cwd = projectWorkdir(proj, config, home);
          send(
            socket,
            "repo.git_branch_detail.result",
            inspectLocalBranchDetail(cwd, branch, baseBranch, requestedRepo),
            f.id,
          );
        } catch (e) {
          send(socket, "repo.git_branch_detail.result", { ok: false, error: message(e) }, f.id);
        }
      }
      if (f.type === "chat.start") start(f.payload as unknown as ChatStart);
      if (f.type === "chat.received") {
        const run = active.get(String(f.payload.run_id));
        if (run?.socket === socket) run.link?.received();
      }
      if (f.type === "chat.abort") {
        const a = active.get(String(f.payload.run_id));
        if (a && a.socket === socket && (!f.payload.session_id || f.payload.session_id === a.session)) { a.link?.cancel(); a.abort.abort(); }
      }
      if (f.type === "cli_run.start") startCliRun(f.payload as Parameters<typeof startCliRun>[0]);
      if (f.type === "cli_run.abort") {
        const a = active.get(`cli:${String(f.payload.run_id)}`);
        if (a && a.socket === socket) a.abort.abort();
      }
    });
    socket.once("close", (code) => {
      clearInterval(heartbeat);
      clearInterval(accountRefresh);
      pending.forEach((entry) => entry.finish());
      for (const a of active.values())
        if (a.socket === socket) {
          if (a.link && code === 1006 && !closed && !a.abort.signal.aborted) a.link.detach();
          else { a.link?.cancel(); a.abort.abort(); }
        }
      if (ws === socket) {
        ws = undefined;
        superseded = code === 4001;
        log(`disconnected (code=${code})${superseded ? " - replaced by newer connection" : closed ? "" : ` - reconnecting in ${backoff}ms`}`);
        schedule();
      }
    });
  }
  watchConfigs();
  connect();
  return {
    async close() {
      closed = true;
      version++;
      watchers.forEach((w) => w.close());
      watchers = [];
      clearTimeout(reconnect);
      clearTimeout(debounce);
      const connection = ws ? new Promise<void>((resolve) => ws!.once("close", () => resolve())) : Promise.resolve();
      for (const a of active.values()) { a.link?.cancel(); a.abort.abort(); }
      ws?.terminate();
      await Promise.allSettled([connection, ...[...active.values()].map((a) => a.job)]);
    },
  };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const resolved = resolve(process.argv[1]);
  if (import.meta.url === pathToFileURL(resolved).href) return true;
  try {
    return import.meta.url === pathToFileURL(realpathSync(resolved)).href;
  } catch {
    return false;
  }
})();

if (isMain) {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      [
        `Relaydesk Local Bridge v${BRIDGE_VERSION}`,
        "Usage: node relaydesk-bridge.mjs [--config PATH]",
        "Default config: $RELAYDESK_BRIDGE_CONFIG or ~/.config/relaydesk-bridge/config.json",
      ].join("\n"),
    );
  } else if (args.includes("--version") || args.includes("-v")) {
    console.log(BRIDGE_VERSION);
  } else if (args.length && (args[0] !== "--config" || args.length !== 2)) {
    console.error("Usage: node relaydesk-bridge.mjs [--config PATH]");
    process.exitCode = 1;
  } else {
    try {
      const configPath =
        args[1] ?? process.env.RELAYDESK_BRIDGE_CONFIG ?? join(homedir(), ".config/relaydesk-bridge/config.json");
      const daemon = await startBridgeDaemon({ configPath, verbose: true });
      for (const sig of ["SIGTERM", "SIGINT"] as const)
        process.once(sig, () => {
          void daemon.close();
        });
    } catch (err) {
      console.error(
        `Unable to start bridge: ${err instanceof Error ? err.message : "check local configuration and file permissions."}`,
      );
      process.exitCode = 1;
    }
  }
}
