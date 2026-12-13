import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { getAgentVersion } from "./agent-version.js";

export async function connectMcpClient(mcpUrl: URL, apiKey: string, requestOptions?: { redirect: "error" }): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(mcpUrl, {
    requestInit: {
      ...requestOptions,
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
    },
  });

  const client = new Client({
    name: "projectmind-agent",
    version: getAgentVersion(),
  });

  await client.connect(transport);
  return client;
}

/** True when the control plane rejected the bearer key (revoked, expired, or unknown). */
export function isMcpAuthRejectedError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /UNAUTHORIZED|Missing or invalid auth/i.test(message);
}

export function toolText(result: {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
}): string {
  return (
    result.content
      ?.map((part) => ("text" in part && part.text ? part.text : JSON.stringify(part)))
      .join("\n") || ""
  );
}

export function parseToolJson<T>(result: {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
}): T {
  if ("isError" in result && result.isError) {
    throw new Error(toolText(result) || "MCP tool returned an error");
  }
  const text = toolText(result);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Expected JSON from MCP tool, got: ${text.slice(0, 400)}`);
  }
}

export async function callToolJson<T>(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const result = await client.callTool({ name, arguments: args }, undefined, signal && { signal });
  return parseToolJson<T>(
    result as { content?: Array<{ type: string; text?: string }>; isError?: boolean },
  );
}
