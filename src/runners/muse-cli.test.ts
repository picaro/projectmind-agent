import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMuseCliRunner, museMcpArgs, resolveMuseCliModel } from "./muse-cli.js";

const event = (payload_type: string, payload: object) =>
  JSON.stringify({ payload_type, payload });

describe("muse_cli runner", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "muse-test-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** A stand-in `muse` that prints the given lines and exits. */
  async function fakeMuse(lines: string[], code = 0): Promise<string> {
    const file = path.join(dir, "muse");
    const body = lines.map((line) => `printf '%s\\n' '${line}'`).join("\n");
    await writeFile(file, `#!/bin/sh\n${body}\nexit ${code}\n`);
    await chmod(file, 0o755);
    return file;
  }

  const input = () => ({
    cwd: dir,
    prompt: "do it",
    onLog: () => {},
    signal: new AbortController().signal,
  });

  it("keeps only muse model ids", () => {
    expect(resolveMuseCliModel("muse-spark-1.3")).toBe("muse-spark-1.3");
    expect(resolveMuseCliModel("composer-2.5")).toBeUndefined();
  });

  it("passes the MCP key by env reference, not on argv", () => {
    expect(museMcpArgs("https://x.test/api/mcp")[1]).toContain(
      '"Authorization":"${PM_MCP_AUTHORIZATION}"',
    );
  });

  it("returns the final text and token usage", async () => {
    const command = await fakeMuse([
      event("run.usage", {
        models: [{ model: "muse-spark-1.3", input_tokens: 10, output_tokens: 4 }],
      }),
      event("run.terminal.completed", { text: "Done." }),
    ]);
    const result = await createMuseCliRunner({ command }).run(input());
    expect(result).toMatchObject({
      status: "succeeded",
      summary: "Done.",
      model: "muse-spark-1.3",
      stats: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
    });
  });

  it("fails with the reason from the terminal event", async () => {
    const command = await fakeMuse(
      [event("run.terminal.failed", { reason: "model step limit" })],
      1,
    );
    const result = await createMuseCliRunner({ command }).run(input());
    expect(result).toMatchObject({
      status: "failed",
      error: "Muse CLI exited with code 1: model step limit",
    });
  });
});
