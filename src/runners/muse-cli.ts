import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCliProcess, tryParseJsonLine } from "./cli-process.js";
import type { Runner, RunnerResult, RunnerUsageStats } from "./types.js";

/** Holds the job's `Authorization` header so the key never reaches Muse's argv. */
const MCP_AUTH_ENV = "PM_MCP_AUTHORIZATION";

/** Only `muse-*` ids are passed through; other runners' leftovers would be refused. */
export function resolveMuseCliModel(model?: string | null): string | undefined {
  const trimmed = model?.trim() ?? "";
  return trimmed.startsWith("muse-") ? trimmed : undefined;
}

/** `-c` flag registering ProjectMind MCP for one `muse exec` run. */
export function museMcpArgs(url: string): string[] {
  const server = {
    transport: "streamable_http",
    url,
    headers: { Authorization: `\${${MCP_AUTH_ENV}}` },
    enabled: true,
    mode: "optional",
  };
  return ["-c", `mcp_servers.projectmind=${JSON.stringify(server)}`];
}

type MuseEvent =
  | { kind: "final"; text: string }
  | { kind: "failed"; error: string }
  | { kind: "usage"; model?: string; stats: RunnerUsageStats };

/** Read the events we need from one `muse exec --json` line; null for the rest. */
export function parseMuseEvent(obj: Record<string, unknown>): MuseEvent | null {
  const type = typeof obj.payload_type === "string" ? obj.payload_type : "";
  const payload = obj.payload as Record<string, unknown> | undefined;
  if (!payload) return null;
  const text = typeof payload.text === "string" ? payload.text : "";

  if (type === "run.terminal.completed") return { kind: "final", text };
  if (type.startsWith("run.terminal.")) {
    const reason = typeof payload.reason === "string" ? payload.reason : "";
    return { kind: "failed", error: reason || text || type };
  }
  if (type === "run.usage") {
    const models = Array.isArray(payload.models)
      ? (payload.models as Array<Record<string, unknown>>)
      : [];
    const sum = (key: string) => models.reduce((total, row) => total + (Number(row[key]) || 0), 0);
    const model = models.find((row) => typeof row.model === "string")?.model as string | undefined;
    const inputTokens = sum("input_tokens");
    const outputTokens = sum("output_tokens");
    return {
      kind: "usage",
      model,
      stats: {
        inputTokens,
        outputTokens,
        cacheReadTokens: sum("cached_tokens"),
        totalTokens: inputTokens + outputTokens,
      },
    };
  }
  return null;
}

/**
 * Meta Muse Code (`muse exec`) non-interactive runner.
 * Auth: `META_API_KEY`, or a stored `muse login` / `muse auth set` credential.
 */
export function createMuseCliRunner(options: {
  /** Binary name or path. Default: muse */
  command?: string;
  model?: string;
  /** Extra args after fixed flags. */
  extraArgs?: string[];
  /**
   * Also drop the OS sandbox (`--yolo`). Default false: approval prompts are
   * skipped (nobody can answer them) but the sandbox still contains commands.
   */
  yolo?: boolean;
}): Runner {
  const command =
    options.command?.trim() ||
    process.env.IMEMORY_MUSE_CLI_BIN?.trim() ||
    process.env.MUSE_CLI_BIN?.trim() ||
    "muse";
  const configured = options.model?.trim() || process.env.IMEMORY_MUSE_MODEL?.trim();
  const yolo = options.yolo ?? process.env.IMEMORY_MUSE_YOLO?.trim() === "1";

  return {
    name: "muse_cli",
    async run({ cwd, prompt, onLog, signal, mcp }): Promise<RunnerResult> {
      const model = resolveMuseCliModel(configured);
      if (configured && !model && configured !== "auto" && configured !== "default") {
        await onLog(`Dropped foreign model ${configured}; using Muse default`, "status");
      }

      const dir = await mkdtemp(path.join(tmpdir(), "muse-prompt-"));
      try {
        const promptFile = path.join(dir, "prompt.md");
        await writeFile(promptFile, prompt, { encoding: "utf8", mode: 0o600 });

        const args = ["exec", "--json", "--workspace", cwd];
        if (yolo) args.push("--yolo");
        else args.push("--disable-approval", "--sandbox-network", "enabled", "--trust-workspace");
        if (model) args.push("--model", model);
        if (mcp?.url && mcp.apiKey) args.push(...museMcpArgs(mcp.url));
        if (options.extraArgs?.length) args.push(...options.extraArgs);
        args.push("--prompt-file", promptFile);

        await onLog(
          `Starting Muse CLI (${command}) in ${cwd}` + (model ? ` model=${model}` : ""),
          "status",
        );

        let final = "";
        let failure = "";
        let usedModel = model;
        let stats: RunnerUsageStats | undefined;

        const result = await runCliProcess({
          command,
          args,
          cwd,
          env: mcp?.apiKey ? { [MCP_AUTH_ENV]: `Bearer ${mcp.apiKey}` } : undefined,
          signal,
          onLog,
          onStdoutLine: async (line) => {
            const obj = tryParseJsonLine(line);
            if (!obj) return false;
            const event = parseMuseEvent(obj);
            if (event?.kind === "final") {
              final = event.text.trim();
              if (final) await onLog(final.slice(0, 7_000), "log");
            } else if (event?.kind === "failed") {
              failure = event.error;
              await onLog(`[error] ${failure}`.slice(0, 7_000), "error");
            } else if (event?.kind === "usage") {
              stats = event.stats;
              usedModel = event.model ?? usedModel;
            }
            // Everything else is internal session bookkeeping (and echoes the prompt).
            return true;
          },
        });

        const base = {
          summary: final.slice(0, 8_000),
          model: usedModel || "default",
          ...(stats ? { stats } : {}),
        };

        if (result.cancelled || signal.aborted) {
          return { ...base, status: "cancelled", summary: base.summary || "Cancelled" };
        }
        if (result.code !== 0) {
          const detail = failure || result.stderr.trim().slice(-4_000);
          return {
            ...base,
            status: "failed",
            error:
              `Muse CLI exited with code ${result.code ?? "?"}` + (detail ? `: ${detail}` : ""),
          };
        }
        return { ...base, status: "succeeded", summary: base.summary || "Muse CLI finished" };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}
