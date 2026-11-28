import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveRuntimeBin } from "./catalog.ts";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SidebarAccount } from "../../app/lib/types.ts";

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function accountFrom(status: any) {
  const identity = text(status?.email)?.toLowerCase();
  if (!identity) return null;
  const tier = (text(status.planStatus?.planInfo?.planName) ?? text(status.userTier?.name))?.replace(/^Google AI\s+/i, "");
  const avatar = text(status.profilePictureUrl);
  return {
    id: `gemini:${createHash("sha256").update(identity).digest("hex")}`, identity,
    name: text(status.name), service: "Gemini",
    avatarUrl: avatar && (/^https:\/\//i.test(avatar) || /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/i.test(avatar)) ? avatar : null,
    plan: tier?.toLowerCase() === "pro" ? "Ultra" : tier ?? null,
  };
}

const exec = promisify(execFile);
const quotaBuckets = [
  ["gemini-5h", "Gemini 5-hour"],
  ["gemini-weekly", "Gemini weekly"],
  ["3p-5h", "Claude & GPT · 5h"],
  ["3p-weekly", "Claude & GPT · 7d"],
] as const;

async function readQuota(bin: string, signal: AbortSignal): Promise<SidebarAccount["windows"]> {
  const { stdout } = await exec(bin, ["-p", "/usage", "--output-format", "json"], {
    signal, timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024,
  });
  const command = JSON.parse(stdout)?.command;
  const groups = command?.data?.groups;
  if (command?.name !== "usage" || !Array.isArray(groups)) return [];
  const buckets = groups.flatMap(group => Array.isArray(group?.buckets) ? group.buckets : []);
  return quotaBuckets.flatMap(([id, label]) => {
    const bucket = buckets.find(item => item?.id === id);
    if (!bucket) return [];
    const fraction = bucket.remaining_fraction;
    const reset = Date.parse(text(bucket.reset_time) ?? "");
    return [{ label, remainingPercent: typeof fraction === "number" && fraction >= 0 && fraction <= 1
      ? Math.round(100 * fraction) : null, resetsAt: reset > 0 ? new Date(reset).toISOString() : null }];
  });
}

async function readProfile(signal: AbortSignal) {
  const dir = join(homedir(), ".gemini", "antigravity", "daemon");
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  let profile: ReturnType<typeof accountFrom> = null;
  for (const entry of entries) {
    if (!entry.isFile() || !/^hub_\d+\.json$/.test(entry.name)) continue;
    try {
      const { httpPort, csrfToken, pid } = JSON.parse(await readFile(join(dir, entry.name), "utf8"));
      if (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535 || entry.name !== `hub_${httpPort}.json` ||
          !Number.isSafeInteger(pid) || pid < 1 || !text(csrfToken)) continue;
      process.kill(pid, 0);
      const response = await fetch(`http://127.0.0.1:${httpPort}/exa.language_server_pb.LanguageServerService/GetUserStatus`, {
        method: "POST", redirect: "error", signal, body: "{}",
        headers: { "content-type": "application/json", "x-codeium-csrf-token": csrfToken },
      });
      if (!response.ok) throw new Error("Antigravity RPC failed");
      const next = accountFrom((await response.json())?.userStatus);
      if (!next) continue;
      // /usage has no identity field. Conflicting live profiles make attribution ambiguous.
      if (profile && profile.id !== next.id) return { profile, ambiguous: true };
      profile = next;
    } catch {
      // A stopped daemon can leave its discovery file behind.
      if (signal.aborted) break;
    }
  }
  return profile && { profile, ambiguous: signal.aborted };
}

export async function readGeminiAccount(configuredBin?: string): Promise<SidebarAccount | null> {
  const signal = AbortSignal.timeout(16_000);
  const before = await readProfile(signal);
  if (!before) return null;
  const unverified = { ...before.profile, status: "unverified" as const, windows: [] };
  if (before.ambiguous) return unverified;
  const bin = await resolveRuntimeBin("agy", configuredBin, homedir());
  const windows = await readQuota(bin, signal).catch(() => []);
  const after = await readProfile(signal);
  if (!after || after.ambiguous || before.profile.id !== after.profile.id) return unverified;
  return { ...after.profile, windows, status: windows.length ? "ready" : "unavailable" };
}
