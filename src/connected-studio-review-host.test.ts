import { describe, expect, it, vi } from "vitest";
import { bindConnectedStudioReviewHost } from "./connected-studio-review-host.js";

describe("Connected Studio review host", () => {
  it("requires native approval for writes and refuses a revoked session", async () => {
    const live = {
      projectSlug: "game",
      deviceId: "device",
      sessionId: "session",
      revoked: false,
    };
    const approve = vi.fn(async () => true);
    const request = vi.fn(async () => ({ result: { revision: 2, transactionId: "tx" } }));
    const host = bindConnectedStudioReviewHost({
      projectSlug: "game",
      deviceId: "device",
      sessionId: "session",
      channel: { request },
      authorize: async () => {},
      approve,
      signal: new AbortController().signal,
      git: {
        inspect: async () => ({}),
        revert: async () => {},
        deliver: async () => {},
      },
      live: () => live,
    });
    await host.invoke({ command: "edits.apply", params: { expectedRevision: 1, planId: "plan" } });
    expect(approve).toHaveBeenCalledWith("edits.apply");
    live.revoked = true;
    await expect(
      host.invoke({ command: "scene.list", params: { limit: 10 } }),
    ).rejects.toThrow("no longer valid");
    expect(request).toHaveBeenCalledOnce();
    expect(Object.isFrozen(host)).toBe(true);
    expect(Object.isFrozen(host.git)).toBe(true);
  });

  it("does not invoke the editor when native approval is declined", async () => {
    const request = vi.fn();
    const host = bindConnectedStudioReviewHost({
      projectSlug: "game",
      deviceId: "device",
      sessionId: "session",
      channel: { request },
      authorize: async () => {},
      approve: async () => false,
      signal: new AbortController().signal,
      git: {
        inspect: async () => ({}),
        revert: async () => {},
        deliver: async () => {},
      },
      live: () => ({
        projectSlug: "game",
        deviceId: "device",
        sessionId: "session",
        revoked: false,
      }),
    });
    await expect(host.invoke({ command: "play.start", params: {} })).rejects.toThrow(
      "Native approval required",
    );
    expect(request).not.toHaveBeenCalled();
  });

  it("lets play.stop run without a second native approval", async () => {
    const approve = vi.fn(async () => false);
    const request = vi.fn(async () => ({ result: { stopped: true } }));
    const host = bindConnectedStudioReviewHost({
      projectSlug: "game",
      deviceId: "device",
      sessionId: "session",
      channel: { request },
      authorize: async () => {},
      approve,
      signal: new AbortController().signal,
      git: {
        inspect: async () => ({}),
        revert: async () => {},
        deliver: async () => {},
      },
      live: () => ({
        projectSlug: "game",
        deviceId: "device",
        sessionId: "session",
        revoked: false,
      }),
    });
    await expect(host.invoke({ command: "play.stop", params: {} })).resolves.toEqual({
      stopped: true,
    });
    expect(approve).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledOnce();
  });

  it("delegates Git revert and delivery to the local adapter consent gate", async () => {
    const revert = vi.fn(async () => {});
    const deliver = vi.fn(async () => {});
    const approve = vi.fn(async () => false);
    const host = bindConnectedStudioReviewHost({
      projectSlug: "game",
      deviceId: "device",
      sessionId: "session",
      channel: { request: vi.fn() },
      authorize: async () => {},
      approve,
      signal: new AbortController().signal,
      git: {
        inspect: async () => ({}),
        revert,
        deliver,
      },
      live: () => ({
        projectSlug: "game",
        deviceId: "device",
        sessionId: "session",
        revoked: false,
      }),
    });
    await host.git.revert("op-1");
    await host.git.deliver("commit");
    expect(revert).toHaveBeenCalledWith("op-1");
    expect(deliver).toHaveBeenCalledWith("commit");
    expect(approve).not.toHaveBeenCalled();
  });
});
