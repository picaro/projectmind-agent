import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openGodotStudioConnection } from "./godot-studio-connection.js";

let root: string;
let abort: AbortController;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "pm-studio-")));
  abort = new AbortController();
  await writeFile(
    join(root, "project.godot"),
    'config_version=5\n[application]\nconfig/name="Studio Test"\n',
  );
});

afterEach(async () => {
  abort.abort();
  await rm(root, { recursive: true, force: true });
});

describe("native Godot Studio connection", () => {
  it("requires the exact local project and only accepts one authenticated peer", async () => {
    const authorize = vi.fn(async () => {});
    const editor = await openGodotStudioConnection(
      root,
      authorize,
      abort.signal,
    );
    const hello = {
      hello: "1.0",
      adapterVersion: "0.1.0",
      version: "4.4.1",
      credential: editor.credential,
      projectRoot: root + "/",
    };
    const stranger = connect(editor.port, "127.0.0.1");
    const rejected = once(stranger, "close");
    stranger.write(
      JSON.stringify({ ...hello, projectRoot: root + "/other/" }) + "\n",
    );
    await rejected;
    expect(authorize).toHaveBeenCalledTimes(1);

    const peer = connect(editor.port, "127.0.0.1");
    const frames = createInterface({ input: peer })[Symbol.asyncIterator]();
    peer.write(JSON.stringify(hello) + "\n");
    expect(JSON.parse((await frames.next()).value!)).toEqual({
      authenticated: true,
    });
    const request = JSON.parse((await frames.next()).value!);
    expect(request).toMatchObject({ command: "editor.status", params: {} });
    peer.write(
      JSON.stringify({
        requestId: request.requestId,
        result: { state: "ready", dirty: false },
      }) + "\n",
    );
    await expect(editor.connected).resolves.toBe(true);
    expect(authorize).toHaveBeenCalledTimes(2);
    const listed = editor.request("scene.list", { limit: 10 }, abort.signal);
    const command = JSON.parse((await frames.next()).value!);
    expect(command).toMatchObject({ command: "scene.list", params: { limit: 10 } });
    peer.write(
      JSON.stringify({
        requestId: command.requestId,
        result: { revision: 1, scenes: [] },
      }) + "\n",
    );
    await expect(listed).resolves.toMatchObject({
      result: { revision: 1, scenes: [] },
    });
    abort.abort();
    await editor.closed;
    await frames.return?.();
  });

  it("accepts a rewritten project marker that stays a plain project file", async () => {
    const editor = await openGodotStudioConnection(root, async () => {}, abort.signal);
    await writeFile(
      join(root, "project.godot"),
      'config_version=5\n[application]\nconfig/name="Studio Test rewritten"\n',
    );
    const peer = connect(editor.port, "127.0.0.1");
    const frames = createInterface({ input: peer })[Symbol.asyncIterator]();
    peer.write(
      JSON.stringify({
        hello: "1.0",
        adapterVersion: "0.1.0",
        version: "4.4.1",
        credential: editor.credential,
        projectRoot: root + "/",
      }) + "\n",
    );
    expect(JSON.parse((await frames.next()).value!)).toEqual({ authenticated: true });
    const request = JSON.parse((await frames.next()).value!);
    peer.write(
      JSON.stringify({
        requestId: request.requestId,
        result: { state: "ready", dirty: false },
      }) + "\n",
    );
    await expect(editor.connected).resolves.toBe(true);
    abort.abort();
    await editor.closed;
    await frames.return?.();
  });

  it("refuses a Godot plugin when authorization is withdrawn during pairing", async () => {
    const authorize = vi.fn(async () => {});
    authorize
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Revoked"));
    const editor = await openGodotStudioConnection(
      root,
      authorize,
      abort.signal,
    );
    const peer = connect(editor.port, "127.0.0.1");
    const closed = once(peer, "close");
    peer.write(
      JSON.stringify({
        hello: "1.0",
        adapterVersion: "0.1.0",
        version: "4.4.1",
        credential: editor.credential,
        projectRoot: root + "/",
      }) + "\n",
    );
    await closed;
    abort.abort();
    await expect(editor.connected).resolves.toBe(false);
  });

  it.skipIf(!process.env.GODOT_BIN || !process.env.GODOT_STUDIO_PLUGIN_DIR)(
    "connects to the real Godot ProjectMind dock and checks editor status",
    async () => {
      const editor = await openGodotStudioConnection(
        root,
        async () => {},
        abort.signal,
      );
      const pluginDir = join(root, "addons", "projectmind");
      await mkdir(pluginDir, { recursive: true });
      const source = process.env.GODOT_STUDIO_PLUGIN_DIR!;
      await writeFile(
        join(pluginDir, "plugin.cfg"),
        await readFile(join(source, "plugin.cfg")),
      );
      const plugin = await readFile(join(source, "plugin.gd"), "utf8");
      // Drive the real dock's Connect action in the synthetic fixture.
      const connectAction = [
        "set_process(true)",
        '\tcall_deferred("_studio_smoke_connect")',
        "",
        "func _studio_smoke_connect() -> void:",
        "\tawait get_tree().create_timer(0.5).timeout",
        '\tget_editor_interface().open_scene_from_path("res://main.tscn")',
        "\tport.value = " + editor.port,
        '\tsecret.text = "' + editor.credential + '"',
        '\tprint("Studio smoke: connecting from the ProjectMind dock")',
        "\t_connect_agent()",
      ].join("\n");
      await writeFile(
        join(pluginDir, "plugin.gd"),
        plugin.replace("set_process(true)", connectAction),
      );
      await writeFile(
        join(root, "main.tscn"),
        '[gd_scene format=3]\n[node name="Main" type="Node2D"]\n',
      );
      await writeFile(
        join(root, "project.godot"),
        'config_version=5\n[application]\nconfig/name="Studio Test"\n[editor_plugins]\nenabled=PackedStringArray("res://addons/projectmind/plugin.cfg")\n',
      );
      const child = spawn(
        process.env.GODOT_BIN!,
        [
          "--headless",
          "--verbose",
          "--editor",
          "--path",
          root,
          ...(process.platform === "darwin"
            ? ["-ApplePersistenceIgnoreState", "YES"]
            : []),
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            HOME: process.env.HOME,
            USER: process.env.USER,
            LOGNAME: process.env.LOGNAME,
            PATH: process.env.PATH,
            TMPDIR: process.env.TMPDIR,
          },
        },
      );
      let output = "";
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (chunk: Buffer) => {
          output = (output + chunk.toString()).slice(-4000);
        });
      }
      const exit = once(child, "exit");
      const timer = setTimeout(() => abort.abort(), 90_000);
      try {
        const connected = await Promise.race([
          editor.connected,
          exit.then(() => false),
        ]);
        expect(
          connected,
          output.replaceAll(editor.credential, "[credential]"),
        ).toBe(true);
      } finally {
        clearTimeout(timer);
        abort.abort();
        child.kill("SIGKILL");
        await exit;
      }
    },
    105_000,
  );
});
