import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readBuildFile, sandboxArgv, sandboxEnv } from "./engine-build-sandbox.js";

let root: string;
let work: string;
let secret: string;

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pm-engine-sandbox-")));
  work = path.join(root, "work");
  fs.mkdirSync(path.join(work, "home"), { recursive: true });
  secret = path.join(root, "secret.txt");
  fs.writeFileSync(secret, "top-secret");
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** Runs a script with this Node binary standing in for the engine, inside the sandbox. */
function sandboxed(script: string): Promise<string> {
  const argv = sandboxArgv(
    [process.execPath, "-e", `(async () => { ${script} })().then(() => console.log("ALLOWED"), (e) => console.log(e.code ?? e.message))`],
    work,
  );
  const env = sandboxEnv({ PATH: "/usr/bin:/bin" }, path.join(work, "home"), work);
  return new Promise((resolve, reject) => {
    execFile(argv[0]!, argv.slice(1), { cwd: work, env, timeout: 20_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${err.message}\n${stderr}`));
      else resolve(stdout.trim());
    });
  });
}

const fsp = `const fs = require("node:fs");`;
const j = JSON.stringify;

describe.skipIf(process.platform !== "darwin")("Godot sandbox", () => {
  it("lets the engine read and write its work dir", async () => {
    expect(await sandboxed(`${fsp} fs.writeFileSync("a.txt", "x"); fs.readFileSync("a.txt");`)).toBe("ALLOWED");
  });

  it("blocks reading outside it, also through /System/Volumes/Data", async () => {
    expect(await sandboxed(`${fsp} fs.readFileSync(${j(secret)});`)).toBe("EPERM");
    const alias = `/System/Volumes/Data${secret}`;
    expect(fs.readFileSync(alias, "utf8")).toBe("top-secret");
    expect(await sandboxed(`${fsp} fs.readFileSync(${j(alias)});`)).toBe("EPERM");
    expect(await sandboxed(`${fsp} fs.readdirSync(${j(os.homedir())});`)).toBe("EPERM");
  });

  it("blocks writing outside it", async () => {
    expect(await sandboxed(`${fsp} fs.writeFileSync(${j(path.join(root, "out.txt"))}, "x");`)).toBe("EPERM");
    expect(fs.existsSync(path.join(root, "out.txt"))).toBe(false);
  });

  it("blocks the network", async () => {
    const connect = `await new Promise((ok, no) => require("node:net").connect(443, "1.1.1.1").once("connect", ok).once("error", no));`;
    expect(await sandboxed(connect)).toBe("EPERM");
    const listen = `await new Promise((ok, no) => require("node:net").createServer().once("error", no).listen(0, "127.0.0.1", ok));`;
    expect(await sandboxed(listen)).toBe("EPERM");
  });

  it("blocks starting programs, the engine included", async () => {
    const run = (bin: string) =>
      `const r = require("node:child_process").spawnSync(${j(bin)}, ["--version"]); if (r.error) throw r.error;`;
    expect(await sandboxed(run("/bin/sh"))).toBe("EPERM");
    expect(await sandboxed(run(process.execPath))).toBe("EPERM");
  });

  it("blocks planting links the unsandboxed agent could follow", async () => {
    expect(await sandboxed(`${fsp} fs.symlinkSync(${j(secret)}, "sym");`)).toBe("EPERM");
    expect(await sandboxed(`${fsp} fs.linkSync(${j(secret)}, "hard");`)).toBe("EPERM");
    expect(fs.readdirSync(work)).not.toContain("sym");
    expect(fs.readdirSync(work)).not.toContain("hard");
  });
});

describe("readBuildFile", () => {
  it("reads a plain file inside the root and nothing that points elsewhere", () => {
    const dir = path.join(root, "out");
    fs.mkdirSync(path.join(dir, "web"), { recursive: true });
    fs.writeFileSync(path.join(dir, "web", "index.html"), "<html>");
    expect(readBuildFile(dir, path.join(dir, "web", "index.html"), 100)?.toString()).toBe("<html>");
    expect(readBuildFile(dir, path.join(dir, "web", "index.html"), 3)).toBeNull();

    fs.symlinkSync(secret, path.join(dir, "web", "sym"));
    fs.linkSync(secret, path.join(dir, "web", "hard"));
    fs.symlinkSync(root, path.join(dir, "up"));
    for (const name of ["web/sym", "web/hard", "up/secret.txt"]) {
      expect(readBuildFile(dir, path.join(dir, name), 100)).toBeNull();
    }
    expect(readBuildFile(dir, secret, 100)).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
