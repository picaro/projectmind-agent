import { afterEach, describe, expect, it, vi } from "vitest";
import { clearActiveJob, setActiveJob } from "./lease-keepalive.js";

const callToolJson = vi.fn();

vi.mock("./mcp-client.js", () => ({
  callToolJson: (...args: unknown[]) => callToolJson(...args),
}));

import {
  AGENT_PROTOCOL_SUPPORTED_VERSIONS,
  AGENT_PROTOCOL_VERSION,
  callJobToolJson,
  claimLeaseGeneration,
  parseLeaseGeneration,
  withLeaseGeneration,
} from "./job-fence.js";

describe("job fence helpers", () => {
  afterEach(() => {
    clearActiveJob();
    callToolJson.mockReset();
  });

  it("advertises protocol 1.1 while remaining compatible with 1.0", () => {
    expect(AGENT_PROTOCOL_VERSION).toBe("1.1");
    expect(AGENT_PROTOCOL_SUPPORTED_VERSIONS).toEqual(["1.1", "1.0"]);
  });

  it("parses claim-time generation from camelCase or snake_case", () => {
    expect(parseLeaseGeneration(4)).toBe(4);
    expect(parseLeaseGeneration("7")).toBe(7);
    expect(parseLeaseGeneration(-1)).toBeUndefined();
    expect(claimLeaseGeneration({ leaseGeneration: 3 })).toBe(3);
    expect(claimLeaseGeneration({ lease_generation: 9 })).toBe(9);
    expect(claimLeaseGeneration({})).toBeUndefined();
  });

  it("attaches generation only when the claim issued one", () => {
    expect(withLeaseGeneration({ jobId: "j1" }, 2)).toEqual({
      jobId: "j1",
      leaseGeneration: 2,
    });
    expect(withLeaseGeneration({ jobId: "j1" }, undefined)).toEqual({ jobId: "j1" });
  });

  it("echoes the active claim generation on protected callbacks", async () => {
    setActiveJob("job-1", "host:Mac", 6);
    callToolJson.mockResolvedValue({});
    await callJobToolJson({} as never, "renewAgentJobLease", {
      jobId: "job-1",
      agentKey: "host:Mac",
    });
    expect(callToolJson).toHaveBeenCalledWith(
      {},
      "renewAgentJobLease",
      { jobId: "job-1", agentKey: "host:Mac", leaseGeneration: 6 },
    );
  });

  it("does not invent a generation for unprotected tools", async () => {
    setActiveJob("job-1", "host:Mac", 6);
    callToolJson.mockResolvedValue({ job: { status: "running" } });
    await callJobToolJson({} as never, "getAgentJob", { jobId: "job-1" });
    expect(callToolJson).toHaveBeenCalledWith({}, "getAgentJob", { jobId: "job-1" });
  });
});
