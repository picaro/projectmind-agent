import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type BlenderDiscoveryResult = {
  available: boolean;
  binaryPath: string | null;
  version: string | null;
};

function expandTilde(input: string, homeDir: string): string {
  if (input === "~") return homeDir;
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(homeDir, input.slice(2));
  }
  return input;
}

function isExecutableFile(
  candidate: string,
  platform: NodeJS.Platform,
  fsImpl: Pick<typeof fs, "statSync" | "accessSync">,
): boolean {
  try {
    const stat = fsImpl.statSync(candidate);
    if (!stat.isFile()) return false;
    if (platform !== "win32") {
      fsImpl.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate the Blender CLI binary across macOS, Linux, and Windows.
 * Explicit `BLENDER_BIN` takes precedence over standard install paths and `PATH`.
 */
export function resolveBlenderBinary(options?: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  fsImpl?: Pick<typeof fs, "statSync" | "accessSync" | "readdirSync">;
}): string | null {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const fsImpl = options?.fsImpl ?? fs;
  const home = env.HOME?.trim() || os.homedir();

  const configured = env.BLENDER_BIN?.trim();
  if (configured) {
    const resolved = path.resolve(expandTilde(configured, home));
    return isExecutableFile(resolved, platform, fsImpl) ? resolved : null;
  }

  const candidates: string[] = [];
  if (platform === "darwin") {
    candidates.push(
      "/Applications/Blender.app/Contents/MacOS/Blender",
      path.join(home, "Applications", "Blender.app", "Contents", "MacOS", "Blender"),
    );
  } else if (platform === "linux") {
    candidates.push("/usr/bin/blender", "/usr/local/bin/blender", "/snap/bin/blender");
  } else if (platform === "win32") {
    const programFiles = env.ProgramFiles?.trim() || "C:\\Program Files";
    const foundationDir = path.join(programFiles, "Blender Foundation");
    try {
      const entries = fsImpl.readdirSync(foundationDir).sort().reverse();
      for (const entry of entries) {
        if (/^blender\b/i.test(entry)) {
          candidates.push(path.join(foundationDir, entry, "blender.exe"));
        }
      }
    } catch {
      // ignore missing Blender Foundation dir
    }
  }

  const pathEnv = env.PATH ?? "";
  const binNames = platform === "win32" ? ["blender.exe", "blender.cmd"] : ["blender", "Blender"];
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    for (const binName of binNames) {
      candidates.push(path.join(dir, binName));
    }
  }

  for (const candidate of new Set(candidates)) {
    if (isExecutableFile(candidate, platform, fsImpl)) {
      return candidate;
    }
  }
  return null;
}

export function parseBlenderVersionOutput(stdout: string): string | null {
  const firstLine = stdout
    .split(/\r?\n/)
    .map((line) => line.replace(/[\u0000-\u001f\u007f]+/g, " ").trim())
    .find(Boolean);
  if (!firstLine) return null;
  const match = firstLine.match(/^Blender\s+(.+)$/i);
  if (!match) return null;
  const cleaned = match[1]!.trim().slice(0, 64);
  return cleaned.length > 0 ? cleaned : null;
}

export function detectBlender(options?: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  fsImpl?: Pick<typeof fs, "statSync" | "accessSync" | "readdirSync">;
  runVersion?: (binaryPath: string) => { status: number | null; stdout: string };
}): BlenderDiscoveryResult {
  const binaryPath = resolveBlenderBinary(options);
  if (!binaryPath) {
    return { available: false, binaryPath: null, version: null };
  }

  const runVersion =
    options?.runVersion ??
    ((bin: string) => {
      const proc = spawnSync(bin, ["--version"], {
        encoding: "utf8",
        timeout: 8_000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      return { status: proc.status, stdout: proc.stdout ?? "" };
    });

  try {
    const res = runVersion(binaryPath);
    if (res.status !== 0) {
      return { available: false, binaryPath: null, version: null };
    }
    return {
      available: true,
      binaryPath,
      version: parseBlenderVersionOutput(res.stdout),
    };
  } catch {
    return { available: false, binaryPath: null, version: null };
  }
}
