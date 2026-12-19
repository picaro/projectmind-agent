/**
 * A build runs project code (editor scripts on import, autoloads and the main
 * scene on the smoke run), so every Godot process is confined with macOS
 * `sandbox-exec`: no network, no reading or writing outside the run's work dir
 * apart from the engine and system libraries, and no starting other programs.
 */
import fs from "node:fs";
import path from "node:path";

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

const PROFILE = `(version 1)
(deny default)
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))
(allow sysctl-read)
(allow system-info)
(allow file-read-metadata)
(allow process-exec (literal (param "ENGINE")))
(allow file-read*
  (literal "/")
  (subpath "/System")
  (subpath "/usr/lib")
  (subpath "/usr/share")
  (subpath "/Library/Fonts")
  (subpath "/private/var/db/dyld")
  (subpath "/private/var/db/timezone")
  (literal "/dev/null")
  (literal "/dev/zero")
  (literal "/dev/random")
  (literal "/dev/urandom"))
;; /System/Volumes/Data is a second path to the whole data volume, home folder included.
;; Cryptex dyld lives under /System/Volumes/Preboot and must remain readable on macOS.
(deny file-read* (subpath "/System/Volumes/Data"))
(allow file-read-metadata)
(allow file-read* (subpath "/System/Volumes/Preboot/Cryptexes"))
(allow file-read* (literal "/dev/dtracehelper"))
(allow file-write-data (literal "/dev/dtracehelper"))
(allow file-read* (literal "/Library/Preferences/.GlobalPreferences.plist"))
(allow file-read* (literal "/Library/Managed Preferences"))
(allow file-read* (regex #"^/Library/Managed Preferences/.+/.GlobalPreferences.plist$"))
(allow file-read* (subpath (param "ENGINE_ROOT")) (subpath (param "WORK")))
(allow file-map-executable (subpath "/System/Library") (subpath "/usr/lib") (subpath (param "ENGINE_ROOT")))
(allow file-write* (subpath (param "WORK")))
(allow file-write-data (literal "/dev/null"))
;; A link in the export could make the agent, which is not sandboxed, read outside.
(deny file-write-create (vnode-type SYMLINK))
(deny file-link)
(allow mach-lookup
  (global-name "com.apple.system.opendirectoryd.libinfo")
  (global-name "com.apple.system.logger")
  (global-name "com.apple.logd")
  (global-name "com.apple.system.notification_center")
  (global-name "com.apple.coreservices.launchservicesd")
  (global-name "com.apple.distributed_notifications@Uv3"))
(allow ipc-posix-shm-read-data (ipc-posix-name "apple.shm.notification_center"))
`;

/** The `.app` bundle holding the engine binary, or the binary itself. */
function engineRoot(engine: string): string {
  const bundle = engine.indexOf(".app/Contents/");
  return bundle < 0 ? engine : engine.slice(0, bundle + ".app".length);
}

/**
 * `argv` rewritten to run inside the sandbox, writing only below `workDir`.
 * Both paths are resolved first because the sandbox matches real paths.
 */
export function sandboxArgv(argv: string[], workDir: string): string[] {
  const [engine, ...args] = argv;
  if (!engine) throw new Error("argv is empty");
  const resolved = fs.realpathSync(engine);
  const params = { ENGINE: resolved, ENGINE_ROOT: engineRoot(resolved), WORK: fs.realpathSync(workDir) };
  return [
    SANDBOX_EXEC,
    ...Object.entries(params).flatMap(([key, value]) => ["-D", `${key}=${value}`]),
    "-p",
    PROFILE,
    resolved,
    ...args,
  ];
}

/** A home, caches and temp dir inside the run's work dir, so Godot needs nothing outside it. */
export function sandboxEnv(env: Record<string, string>, home: string, tmp: string): Record<string, string> {
  const support = path.join(home, "Library", "Application Support");
  return {
    ...env,
    HOME: home,
    CFFIXED_USER_HOME: home,
    XDG_DATA_HOME: support,
    XDG_CONFIG_HOME: support,
    XDG_CACHE_HOME: path.join(home, "Library", "Caches"),
    TMPDIR: tmp,
  };
}

/**
 * Read a file a build produced. Null unless it is a plain, singly linked file
 * that really lives inside `root`: no symlink anywhere on the way, no hard
 * link, no pipe or device, and no larger than `maxBytes`.
 */
export function readBuildFile(root: string, file: string, maxBytes: number): Buffer | null {
  let fd: number | null = null;
  try {
    const expected = path.join(fs.realpathSync(root), path.relative(root, file));
    if (fs.realpathSync(file) !== expected) return null;
    fd = fs.openSync(expected, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) return null;
    return fs.readFileSync(fd);
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}
