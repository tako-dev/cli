import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMeshInteractArgs } from "../src/mesh/cmd-args";
import { pauseOrCancelSession } from "../src/mesh/pause-session";
import { tryPauseAgyViaLocalRpc } from "../src/mesh/wakers";

describe("mesh pause/cancel interaction", () => {
  it("parses --action pause and --action cancel cleanly", () => {
    const p1 = parseMeshInteractArgs(["--session", "agy:demo-1", "--action", "pause"]);
    expect(p1.sessionId).toBe("agy:demo-1");
    expect(p1.action).toBe("pause");

    const p2 = parseMeshInteractArgs([], { session_id: "claude:c-1", action: "cancel" });
    expect(p2.sessionId).toBe("claude:c-1");
    expect(p2.action).toBe("cancel");
  });

  it("calls CancelCascadeInvocation only on active AGY daemons and skips RUN_STATE_IDLE", async () => {
    const calledUrls: string[] = [];
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.includes(":54320") && url.endsWith("/GetConversation")) {
        return new Response(
          JSON.stringify({ conversation: { id: "conv-agy-live", state: { runState: "RUN_STATE_IDLE" } } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes(":54321") && url.endsWith("/GetConversation")) {
        return new Response(
          JSON.stringify({ conversation: { id: "conv-agy-live", state: { runState: "RUN_STATE_RUNNING" } } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes(":54321") && url.endsWith("/CancelCascadeInvocation")) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const res = await tryPauseAgyViaLocalRpc("conv-agy-live", {
      daemons: [
        { pid: 88888, httpPort: 54320, csrfToken: "idle-csrf", sourceDir: "test-idle" },
        { pid: 99999, httpPort: 54321, csrfToken: "secret-csrf", sourceDir: "test-run" },
      ],
      fetchFn: fakeFetch,
    });

    expect(res).toEqual({ ok: true, driver: "local_rpc" });
    expect(calledUrls.some((u) => u.includes(":54321") && u.endsWith("/CancelCascadeInvocation"))).toBe(true);
    expect(calledUrls.some((u) => u.includes(":54320") && u.endsWith("/CancelCascadeInvocation"))).toBe(false);
  });

  it("enforces SIGINT safety guards: blocks ancestor PIDs, PID reuse mismatch, idle status, and Windows; allows verified running CLI", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tako-pause-test-"));
    try {
      const baseLive = {
        sessionKey: "claude:c-live",
        clientId: "claude",
        formFactor: "cli" as const,
        pid: 42424,
        status: "running" as const,
        heartbeatAt: Date.now(),
      };
      let signaledPids: number[] = [];
      let markedCount = 0;

      // 1. Ancestor PID MUST be blocked
      const ancRes = await pauseOrCancelSession({
        dbPath: join(tmp, "db.sqlite"),
        takoHome: tmp,
        resolvedKey: "claude:c-live",
        candidateBridgeKeys: ["claude:c-live"],
        action: "pause",
        targetSession: null,
        liveRow: baseLive,
        isLiveAlive: () => true,
        markCompleted: async () => {
          markedCount++;
        },
        deps: {
          platform: "darwin",
          resolvePtySocket: () => undefined,
          checkPidAlive: () => true,
          inspectAncestors: () => [42424, 1000],
          readCmdline: () => "/usr/local/bin/claude --resume c-live",
          sendSigint: (pid) => signaledPids.push(pid),
        },
      });
      expect(ancRes.ok).toBe(false);
      expect(signaledPids).toEqual([]);

      // 2. PID reuse mismatch (command line is unrelated process) MUST be blocked
      const reuseRes = await pauseOrCancelSession({
        dbPath: join(tmp, "db.sqlite"),
        takoHome: tmp,
        resolvedKey: "claude:c-live",
        candidateBridgeKeys: ["claude:c-live"],
        action: "pause",
        targetSession: null,
        liveRow: baseLive,
        isLiveAlive: () => true,
        markCompleted: async () => {
          markedCount++;
        },
        deps: {
          platform: "darwin",
          resolvePtySocket: () => undefined,
          checkPidAlive: () => true,
          inspectAncestors: () => [1000],
          readCmdline: () => "/usr/bin/python3 unrelated-server.py",
          sendSigint: (pid) => signaledPids.push(pid),
        },
      });
      expect(reuseRes.ok).toBe(false);
      expect(signaledPids).toEqual([]);

      // 3. Idle session MUST NOT receive SIGINT
      const idleRes = await pauseOrCancelSession({
        dbPath: join(tmp, "db.sqlite"),
        takoHome: tmp,
        resolvedKey: "claude:c-live",
        candidateBridgeKeys: ["claude:c-live"],
        action: "pause",
        targetSession: null,
        liveRow: { ...baseLive, status: "idle_online" },
        isLiveAlive: () => true,
        markCompleted: async () => {
          markedCount++;
        },
        deps: {
          platform: "darwin",
          resolvePtySocket: () => undefined,
          checkPidAlive: () => true,
          inspectAncestors: () => [1000],
          readCmdline: () => "/usr/local/bin/claude",
          sendSigint: (pid) => signaledPids.push(pid),
        },
      });
      expect(idleRes.ok).toBe(false);
      expect(signaledPids).toEqual([]);

      // 4. Windows platform MUST NOT send SIGINT (would hard-terminate)
      const winRes = await pauseOrCancelSession({
        dbPath: join(tmp, "db.sqlite"),
        takoHome: tmp,
        resolvedKey: "claude:c-live",
        candidateBridgeKeys: ["claude:c-live"],
        action: "pause",
        targetSession: null,
        liveRow: baseLive,
        isLiveAlive: () => true,
        markCompleted: async () => {
          markedCount++;
        },
        deps: {
          platform: "win32",
          resolvePtySocket: () => undefined,
          checkPidAlive: () => true,
          inspectAncestors: () => [1000],
          readCmdline: () => "claude.exe",
          sendSigint: (pid) => signaledPids.push(pid),
        },
      });
      expect(winRes.ok).toBe(false);
      expect(signaledPids).toEqual([]);

      // 5. Verified running CLI on macOS/Linux receives SIGINT safely
      const okRes = await pauseOrCancelSession({
        dbPath: join(tmp, "db.sqlite"),
        takoHome: tmp,
        resolvedKey: "claude:c-live",
        candidateBridgeKeys: ["claude:c-live"],
        action: "pause",
        targetSession: null,
        liveRow: baseLive,
        isLiveAlive: () => true,
        markCompleted: async () => {
          markedCount++;
        },
        deps: {
          platform: "darwin",
          resolvePtySocket: () => undefined,
          checkPidAlive: () => true,
          inspectAncestors: () => [1000],
          readCmdline: () => "/opt/homebrew/bin/claude --resume c-live",
          sendSigint: (pid) => signaledPids.push(pid),
        },
      });
      expect(okRes.ok).toBe(true);
      expect(okRes.driver).toBe("process_signal");
      expect(signaledPids).toEqual([42424]);
      expect(markedCount).toBe(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
