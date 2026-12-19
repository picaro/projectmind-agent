import { createInterface } from "node:readline/promises";
import {
  GODOT_STUDIO_CAPABILITIES,
  type GodotStudioCommand,
} from "./godot-studio-connection.js";

const WRITE_COMMANDS = new Set<GodotStudioCommand>([
  "edits.apply",
  "edits.undo",
  "editor.save",
  "play.start",
  "play.stop",
  "asset.import",
]);

export type ConnectedStudioReviewHost = {
  projectSlug: string;
  deviceId: string;
  sessionId: string;
  engine: "GODOT";
  engineVersion: "4.4.1";
  capabilities: readonly GodotStudioCommand[];
  invoke(request: { command: GodotStudioCommand; params: Record<string, unknown> }): Promise<unknown>;
  git: {
    inspect(): Promise<unknown>;
    revert(operationId: string): Promise<void>;
    recover?(operationId: string): Promise<void>;
    deliver(action: "commit" | "push"): Promise<void>;
  };
};

export type GodotStudioChannel = {
  request(
    command: GodotStudioCommand,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown>;
};

export async function nativeApprove(
  terminal: ReturnType<typeof createInterface>,
  prompt: string,
  signal: AbortSignal,
): Promise<boolean> {
  const answer = await terminal.question(prompt + " [y/N] ", { signal });
  return /^y(es)?$/i.test(answer.trim());
}

export function bindConnectedStudioReviewHost(input: {
  projectSlug: string;
  deviceId: string;
  sessionId: string;
  channel: GodotStudioChannel;
  authorize: () => Promise<void>;
  approve: (command: GodotStudioCommand) => Promise<boolean>;
  signal: AbortSignal;
  git: ConnectedStudioReviewHost["git"];
  live: () => { projectSlug: string; deviceId: string; sessionId: string; revoked: boolean };
}): ConnectedStudioReviewHost {
  const captured = {
    projectSlug: input.projectSlug,
    deviceId: input.deviceId,
    sessionId: input.sessionId,
  };

  async function assertLive() {
    input.signal.throwIfAborted();
    await input.authorize();
    const live = input.live();
    if (
      live.revoked ||
      live.projectSlug !== captured.projectSlug ||
      live.deviceId !== captured.deviceId ||
      live.sessionId !== captured.sessionId
    )
      throw new Error("Desktop review session is no longer valid");
  }

  return Object.freeze({
    projectSlug: captured.projectSlug,
    deviceId: captured.deviceId,
    sessionId: captured.sessionId,
    engine: "GODOT" as const,
    engineVersion: "4.4.1" as const,
    capabilities: Object.freeze([...GODOT_STUDIO_CAPABILITIES]),
    async invoke(request) {
      await assertLive();
      if (!(GODOT_STUDIO_CAPABILITIES as readonly string[]).includes(request.command))
        throw new Error("Unavailable capability");
      if (WRITE_COMMANDS.has(request.command) && request.command !== "play.stop") {
        if (!(await input.approve(request.command)))
          throw new Error("Native approval required");
        await assertLive();
      }
      const reply = (await input.channel.request(
        request.command,
        request.params,
        input.signal,
      )) as { error?: string; result?: unknown };
      await assertLive();
      if (!reply || reply.error) throw new Error(reply?.error || "Editor request failed");
      return reply.result;
    },
    git: Object.freeze({
      inspect: async () => {
        await assertLive();
        return input.git.inspect();
      },
      revert: async (operationId: string) => {
        await assertLive();
        await input.git.revert(operationId);
        await assertLive();
      },
      recover: async (operationId: string) => {
        await assertLive();
        if (!input.git.recover) throw new Error("Unavailable capability");
        await input.git.recover(operationId);
        await assertLive();
      },
      deliver: async (action: "commit" | "push") => {
        await assertLive();
        await input.git.deliver(action);
        await assertLive();
      },
    }),
  });
}
