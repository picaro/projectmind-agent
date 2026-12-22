/**
 * Protocol 1.1 job fencing for the desktop agent.
 *
 * A winning claim returns `leaseGeneration`. Every later protected callback
 * must echo that claim-time value. Do not re-fetch the current generation.
 */
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getActiveJob } from "./lease-keepalive.js";
import { callToolJson } from "./mcp-client.js";

/** Current agent ↔ control-plane protocol. 1.1 adds optional `leaseGeneration`. */
export const AGENT_PROTOCOL_VERSION = "1.1" as const;

/** Versions this agent can speak, newest first. */
export const AGENT_PROTOCOL_SUPPORTED_VERSIONS = ["1.1", "1.0"] as const;

/** MCP tools that mutate a claimed job and must carry the claim-time generation. */
export const PROTECTED_JOB_TOOLS = new Set([
  "refreshJobGitToken",
  "reportManagedWorkspaceReady",
  "releaseAgentJob",
  "renewAgentJobLease",
  "updateAgentJobPhase",
  "appendAgentJobEvent",
  "createAgentJobCheckpoint",
  "completeAgentJob",
  "awaitAgentJobUserInput",
  "requestUserAttention",
  "requestDelegation",
  "requestEpicSubagent",
  "cancelDelegation",
  "waitForDelegations",
  "saveVisualSnapshot",
  "saveTaskRollbackSnapshot",
]);

export function parseLeaseGeneration(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

/** Read the claim-time generation from a claim payload or job row. */
export function claimLeaseGeneration(
  source:
    | {
        leaseGeneration?: unknown;
        lease_generation?: unknown;
      }
    | null
    | undefined,
): number | undefined {
  if (!source) return undefined;
  return parseLeaseGeneration(source.leaseGeneration ?? source.lease_generation);
}

export function withLeaseGeneration<T extends Record<string, unknown>>(
  args: T,
  leaseGeneration: number | undefined,
): T & { leaseGeneration?: number } {
  if (typeof leaseGeneration !== "number") return args;
  return { ...args, leaseGeneration };
}

export function leaseGenerationForJob(
  jobId: unknown,
  explicit?: number,
): number | undefined {
  if (typeof explicit === "number") return explicit;
  if (typeof jobId !== "string" || !jobId) return undefined;
  const active = getActiveJob();
  if (active?.jobId === jobId) return active.leaseGeneration;
  return undefined;
}

/**
 * Call an MCP tool, attaching the claim-time generation on protected job
 * callbacks. Unprotected tools pass through unchanged.
 */
export async function callJobToolJson<T>(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  leaseGeneration?: number,
  signal?: AbortSignal,
): Promise<T> {
  const generation = PROTECTED_JOB_TOOLS.has(name)
    ? leaseGenerationForJob(args.jobId, leaseGeneration)
    : undefined;
  const payload = PROTECTED_JOB_TOOLS.has(name)
    ? withLeaseGeneration(args, generation)
    : args;
  return signal
    ? callToolJson<T>(client, name, payload, signal)
    : callToolJson<T>(client, name, payload);
}
