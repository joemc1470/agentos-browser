/**
 * CLI exit regression (pins the 2026-08-25 hang bug).
 *
 * cli.ts's action handlers resolve fine, but some library used transitively
 * by BrowserAPI leaves live handles open, so the Node process would not
 * exit on its own after program.parseAsync() resolved — every MCP call
 * hung at the wrapper's 90s timeout even though the command's actual work
 * (e.g. `cache stats`) had long since finished and its output was sitting
 * in the stdout pipe. The fix was an explicit `process.exit()` call after
 * flushing stdout (see the tail of src/cli.ts). This test spawns the real
 * built CLI as a child process and asserts it exits on its own within a
 * hard timeout — if the explicit-exit fix ever regresses, this test times
 * out and fails instead of silently hanging CI.
 *
 * `cache stats` was chosen because it is read-only (ContentCache.stats()
 * only stat/readdir's ~/.agent-browser/cache, never writes) and needs no
 * network or browser — so this is a clean process-lifecycle probe, not an
 * integration test of fetch behavior.
 */
import { beforeAll, expect, test } from "bun:test";
import { spawn, execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const CLI = join(ROOT, "dist", "cli.js");
const HARD_TIMEOUT_MS = 10_000;

beforeAll(() => {
  if (!existsSync(CLI)) {
    // DoD command is `npm run build && bun test`, so this should already
    // exist; this is a safety net for running `bun test` on its own.
    execSync("npm run build", { cwd: ROOT, stdio: "inherit" });
  }
  if (!existsSync(CLI)) {
    throw new Error(`dist/cli.js still missing after build at ${CLI}`);
  }
}, 120_000);

test("dist/cli.js `cache stats` exits on its own within 10s (does not hang)", async () => {
  const result = await new Promise<{ code: number | null; signal: string | null; stdout: string; timedOut: boolean }>(
    (resolve) => {
      const child = spawn(process.execPath, [CLI, "cache", "stats"], {
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let timedOut = false;

      const killTimer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, HARD_TIMEOUT_MS);

      child.stdout.on("data", (d) => (stdout += d.toString()));
      child.stderr.on("data", (d) => (stderr += d.toString()));

      child.on("exit", (code, signal) => {
        clearTimeout(killTimer);
        resolve({ code, signal, stdout, timedOut });
      });
    }
  );

  // The regression manifests as: process never emits 'exit' on its own, we
  // hit the kill timer, and the child is only reaped by SIGKILL.
  expect(result.timedOut).toBe(false);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("Cache entries:");
  expect(result.stdout).toContain("Cache size:");
}, HARD_TIMEOUT_MS + 5_000);
