import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { once } from "node:events";
import { lstat, realpath } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join, sep } from "node:path";
import { z } from "zod";

const HANDSHAKE_MS = 5_000;
const REQUEST_MS = 30_000;
const MAX_FRAME_BYTES = 262_144;

const helloSchema = z.strictObject({
  hello: z.literal("1.0"),
  adapterVersion: z.literal("0.1.0"),
  version: z.literal("4.4.1"),
  projectRoot: z.string(),
  credential: z.string().length(43),
});
const statusSchema = z.strictObject({
  requestId: z.string(),
  result: z.strictObject({ state: z.literal("ready"), dirty: z.boolean() }),
});

export const GODOT_STUDIO_CAPABILITIES = [
  "scene.list",
  "scene.tree",
  "object.inspect",
  "editor.status",
  "logs.read",
  "edits.plan",
  "edits.apply",
  "edits.undo",
  "editor.save",
  "play.start",
  "play.stop",
  "asset.import",
  "screenshot.capture",
] as const;

export type GodotStudioCommand = (typeof GODOT_STUDIO_CAPABILITIES)[number];

export async function selectGodotProject(path: string): Promise<string> {
  const root = await realpath(path);
  const marker = await lstat(join(root, "project.godot"));
  if (!marker.isFile() || marker.nlink !== 1)
    throw new Error("Select a Godot project folder.");
  return root;
}

/** The native caller owns folder selection, consent, and the session lifetime.
 * After the status handshake the channel stays open for allowlisted editor
 * commands. Browser origins never reach this loopback listener. */
export async function openGodotStudioConnection(
  root: string,
  authorize: () => Promise<void>,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  await authorize();
  if ((await selectGodotProject(root)) !== root)
    throw new Error("Project folder moved.");
  const markerPath = join(root, "project.godot");
  const credential = randomBytes(32).toString("base64url");
  const hash = (value: string) => createHash("sha256").update(value).digest();
  const credentialHash = hash(credential);
  const expectedRoot = join(root, sep).split(sep).join("/");
  const statusRequestId = randomUUID();
  let finishConnection!: (connected: boolean) => void;
  const connected = new Promise<boolean>((resolve) => {
    finishConnection = resolve;
  });
  let peer: Socket | undefined;
  let stopped = false;
  let accepted = false;
  let pending:
    | { id: string; resolve: (data: unknown) => void; reject: (error: Error) => void }
    | undefined;

  const close = () => {
    if (stopped) return;
    stopped = true;
    server.close();
    peer?.destroy();
    pending?.reject(new Error("Editor disconnected"));
    pending = undefined;
    finishConnection(false);
    signal.removeEventListener("abort", close);
  };

  const server = createServer((socket) => {
    if (peer || stopped || accepted || socket.remoteAddress !== "127.0.0.1") {
      socket.destroy();
      return;
    }
    peer = socket;
    let buffer = Buffer.alloc(0);
    let phase: "hello" | "authorizing" | "status" | "connected" = "hello";
    const timer = setTimeout(() => socket.destroy(), HANDSHAKE_MS);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      clearTimeout(timer);
      peer = undefined;
      pending?.reject(new Error("Editor disconnected"));
      pending = undefined;
      if (accepted) close();
    });

    socket.on("data", (data: Buffer) => {
      if (phase === "authorizing" || buffer.length + data.length > MAX_FRAME_BYTES) {
        socket.destroy();
        return;
      }
      buffer = Buffer.concat([buffer, data]);
      while (true) {
        const end = buffer.indexOf(10);
        if (end < 0) return;
        if (buffer.subarray(end + 1).includes(10) && phase !== "connected") {
          socket.destroy();
          return;
        }
        let frame: unknown;
        try {
          frame = JSON.parse(buffer.subarray(0, end).toString("utf8"));
        } catch {
          socket.destroy();
          return;
        }
        buffer = buffer.subarray(end + 1);

        if (phase === "connected") {
          const reply = frame as { requestId?: string };
          if (!pending || reply?.requestId !== pending.id) {
            socket.destroy();
            return;
          }
          const settle = pending;
          pending = undefined;
          settle.resolve(frame);
          continue;
        }

        if (phase === "status") {
          const status = statusSchema.safeParse(frame);
          if (!status.success || status.data.requestId !== statusRequestId) {
            socket.destroy();
            return;
          }
          phase = "connected";
          clearTimeout(timer);
          finishConnection(true);
          continue;
        }

        const hello = helloSchema.safeParse(frame);
        if (
          !hello.success ||
          hello.data.projectRoot !== expectedRoot ||
          !timingSafeEqual(hash(hello.data.credential), credentialHash)
        ) {
          socket.destroy();
          return;
        }

        phase = "authorizing";
        void (async () => {
          await authorize();
          if ((await selectGodotProject(root)) !== root)
            throw new Error("Project folder moved.");
          const current = await lstat(markerPath);
          // Godot's graphical editor rewrites project.godot on startup, so the
          // inode captured when the listener opened is not stable. Keep the
          // path, file type and link-count checks that stop a swapped marker.
          if (!current.isFile() || current.nlink !== 1)
            throw new Error("Project marker changed.");
          if (stopped || socket.destroyed || peer !== socket) return;

          accepted = true;
          server.close(); // One native peer and one use of the credential.
          phase = "status";
          socket.write(JSON.stringify({ authenticated: true }) + "\n");
          socket.write(
            JSON.stringify({
              requestId: statusRequestId,
              command: "editor.status",
              params: {},
              deadline: Date.now() + HANDSHAKE_MS,
            }) + "\n",
          );
        })().catch(() => socket.destroy());
        return;
      }
    });
  });

  try {
    const listening = once(server, "listening", { signal });
    server.listen(0, "127.0.0.1");
    await listening;
    const address = server.address();
    if (signal.aborted || !address || typeof address === "string")
      throw new Error("Local editor listener unavailable.");
    server.on("error", close);
    signal.addEventListener("abort", close, { once: true });
    const closed = new Promise<void>((resolve) =>
      server.once("close", resolve),
    );
    return {
      port: address.port,
      credential,
      connected,
      closed,
      close,
      async request(
        command: GodotStudioCommand,
        params: Record<string, unknown>,
        requestSignal: AbortSignal,
      ) {
        requestSignal.throwIfAborted();
        await authorize();
        requestSignal.throwIfAborted();
        if (stopped || !accepted || !peer || peer.destroyed || pending || signal.aborted)
          throw new Error("Editor unavailable");
        if (!(GODOT_STUDIO_CAPABILITIES as readonly string[]).includes(command))
          throw new Error("Unavailable capability");
        const socket = peer;
        const requestId = randomUUID();
        return new Promise<unknown>((resolve, reject) => {
          const cancel = () => {
            socket.destroy();
            reject(new Error("Request cancelled"));
          };
          const timeout = setTimeout(cancel, REQUEST_MS);
          requestSignal.addEventListener("abort", cancel, { once: true });
          pending = {
            id: requestId,
            resolve: (data) => {
              clearTimeout(timeout);
              requestSignal.removeEventListener("abort", cancel);
              resolve(data);
            },
            reject: (error) => {
              clearTimeout(timeout);
              requestSignal.removeEventListener("abort", cancel);
              reject(error);
            },
          };
          socket.write(
            JSON.stringify({
              requestId,
              command,
              params,
              deadline: Date.now() + REQUEST_MS,
            }) + "\n",
          );
        });
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
