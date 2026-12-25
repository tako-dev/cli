import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildAgyAskQuestionInteractionPayload,
  buildAgyUserInteractionPayload,
  getAgyCascadeTrajectory,
  getAgyPendingInteraction,
  isMatchingAgyInteractionId,
  matchAgyOptionId,
  parseAgyTrajectoryInteractionStatus,
  respondAgyAskQuestionInteraction,
  respondAgyUserInteraction,
} from "../src/mesh/agy-rpc";
import { MeshBus } from "../src/mesh/bus";
import { parseMeshChatArgs, parseMeshInteractArgs, parseMeshLaunchArgs, runMeshCommand } from "../src/mesh/cmd";
import { buildHeadlessLaunchCommand, launchMeshSession } from "../src/mesh/launcher";
import type { AgyLiveDaemon } from "../src/mesh/live-probe";
import { TAKO_MESH_MCP_TOOLS } from "../src/mesh/mcp-server";
import { sanitizeCliResumeModel, validateMeshModelId } from "../src/mesh/protocol";
import { resolveSessionRuntimeState } from "../src/mesh/runtime-state";
import { buildHeadlessResumeCommand, deliverMessageToSession } from "../src/mesh/wakers";
import { SessionDatabase } from "../src/sessions/database";
import { indexSessionCandidates } from "../src/sessions/indexer";
import { SESSION_PARSERS } from "../src/sessions/registry";
import type { UnifiedSession } from "../src/sessions/types";

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

const MOCK_DAEMON: AgyLiveDaemon = {
  pid: process.pid,
  httpPort: 42100,
  csrfToken: "secret-csrf-token-must-never-leak",
  sourceDir: "test",
};

describe("1. AGY universal HandleCascadeUserInteraction protocol (askQuestion & approvals)", () => {
  it("matches ask_question options by exact text, normalized whitespace/case, (Recommended) badge stripping, option.id, 1-based/0-based index, and numbered prefix", () => {
    const options = [
      { id: "1", text: "Next.js (Recommended)" },
      { id: "2", text: "Vite" },
      { id: "3", text: "方案 C（推荐）" },
    ];
    expect(matchAgyOptionId("Next.js (Recommended)", options)).toBe("1");
    expect(matchAgyOptionId("  next.js   (recommended) ", options)).toBe("1");
    expect(matchAgyOptionId("Next.js", options)).toBe("1");
    expect(matchAgyOptionId("(Recommended) Next.js", options)).toBe("1");
    expect(matchAgyOptionId("方案 C", options)).toBe("3");
    expect(matchAgyOptionId("2", options)).toBe("2");
    // P0-2: "0" never aliases option 1 when option ids are 1-based; falls through to writeInResponse
    expect(matchAgyOptionId("0", options)).toBeNull();
    expect(matchAgyOptionId("0", [{ id: "0", text: "Zero Option" }, { id: "1", text: "One" }])).toBe("0");
    expect(matchAgyOptionId("2. Vite", options)).toBe("2");
    expect(matchAgyOptionId("自定义框架 Remix", options)).toBeNull();

    // Exact text match takes precedence over option.id when option text itself is a digit
    const numericTextOptions = [
      { id: "1", text: "2" },
      { id: "2", text: "1" },
    ];
    expect(matchAgyOptionId("2", numericTextOptions)).toBe("1");
  });

  it("builds exact HandleCascadeUserInteraction payloads for single-select, multi-select, writeInResponse, extra message, and reject cancellation", () => {
    const questions = [
      {
        question: "首选框架？",
        options: [
          { id: "1", text: "Next.js (Recommended)" },
          { id: "2", text: "Vite" },
        ],
        isMultiSelect: false,
      },
      {
        question: "需要哪些模块？",
        options: [
          { id: "1", text: "Auth" },
          { id: "2", text: "PWA" },
          { id: "3", text: "i18n" },
        ],
        isMultiSelect: true,
      },
    ];

    // Single + Multi-select via question-keyed Record + extra message
    const multi = buildAgyAskQuestionInteractionPayload({
      nativeId: "conv-1",
      trajectoryId: "traj-1",
      stepIndex: 4,
      questions,
      action: "answer",
      answers: {
        "首选框架？": "Next.js",
        "需要哪些模块？": ["Auth", "i18n"],
      },
      message: "请用 TypeScript",
    });
    expect(multi.ok).toBe(true);
    if (multi.ok) {
      expect(multi.body).toEqual({
        cascadeId: "conv-1",
        interaction: {
          trajectoryId: "traj-1",
          stepIndex: 4,
          askQuestion: {
            responses: [
              {
                question: "首选框架？",
                options: [
                  { id: "1", text: "Next.js (Recommended)" },
                  { id: "2", text: "Vite" },
                ],
                isMultiSelect: false,
                selectedOptionIds: ["1"],
                writeInResponse: "",
                skipped: false,
              },
              {
                question: "需要哪些模块？",
                options: [
                  { id: "1", text: "Auth" },
                  { id: "2", text: "PWA" },
                  { id: "3", text: "i18n" },
                ],
                isMultiSelect: true,
                selectedOptionIds: ["1", "3"],
                writeInResponse: "请用 TypeScript",
                skipped: false,
              },
            ],
            cancelled: false,
          },
        },
      });
    }

    // Single multi-select question accepts string[] directly and comma-separated preset list; natural language comma stays writeInResponse
    const singleMultiQ = [questions[1]];
    const arrayMulti = buildAgyAskQuestionInteractionPayload({
      nativeId: "conv-1",
      trajectoryId: "traj-1",
      stepIndex: 5,
      questions: singleMultiQ,
      action: "answer",
      answers: ["Auth", "PWA"],
    });
    expect(arrayMulti.ok).toBe(true);
    if (arrayMulti.ok) {
      const resp = (arrayMulti.body.interaction.askQuestion as any).responses[0];
      expect(resp.selectedOptionIds).toEqual(["1", "2"]);
      expect(resp.writeInResponse).toBe("");
    }

    const commaPreset = buildAgyAskQuestionInteractionPayload({
      nativeId: "conv-1",
      trajectoryId: "traj-1",
      stepIndex: 5,
      questions: singleMultiQ,
      action: "answer",
      answers: { "0": "Auth, i18n" },
    });
    expect(commaPreset.ok).toBe(true);
    if (commaPreset.ok) {
      expect((commaPreset.body.interaction.askQuestion as any).responses[0].selectedOptionIds).toEqual(["1", "3"]);
    }

    const customWriteIn = buildAgyAskQuestionInteractionPayload({
      nativeId: "conv-1",
      trajectoryId: "traj-1",
      stepIndex: 5,
      questions: singleMultiQ,
      action: "answer",
      answers: { "0": "不需要预设，直接用自定义插件" },
    });
    expect(customWriteIn.ok).toBe(true);
    if (customWriteIn.ok) {
      const resp = (customWriteIn.body.interaction.askQuestion as any).responses[0];
      expect(resp.selectedOptionIds).toEqual([]);
      expect(resp.writeInResponse).toBe("不需要预设，直接用自定义插件");
      expect(resp.skipped).toBe(false);
    }

    // Pure message writeInResponse (no answers)
    const msgOnly = buildAgyAskQuestionInteractionPayload({
      nativeId: "conv-1",
      trajectoryId: "traj-1",
      stepIndex: 5,
      questions: [questions[0]],
      action: "answer",
      message: "改用 SvelteKit",
    });
    expect(msgOnly.ok).toBe(true);
    if (msgOnly.ok) {
      const resp = (msgOnly.body.interaction.askQuestion as any).responses[0];
      expect(resp.selectedOptionIds).toEqual([]);
      expect(resp.writeInResponse).toBe("改用 SvelteKit");
    }

    // Reject sends cancelled: true
    const rejected = buildAgyAskQuestionInteractionPayload({
      nativeId: "conv-1",
      trajectoryId: "traj-1",
      stepIndex: 5,
      questions,
      action: "reject",
    });
    expect(rejected).toEqual({
      ok: true,
      body: {
        cascadeId: "conv-1",
        interaction: {
          trajectoryId: "traj-1",
          stepIndex: 5,
          askQuestion: { responses: [], cancelled: true },
        },
      },
    });
  });

  it("maps and builds payloads for runCommand, permission, filePermission, approvalInteraction, and mcp waiting steps", () => {
    // runCommand
    const rcStatus = parseAgyTrajectoryInteractionStatus(MOCK_DAEMON, "traj-rc", [
      {
        type: "CORTEX_STEP_TYPE_RUN_COMMAND",
        status: "CORTEX_STEP_STATUS_WAITING",
        runCommand: { proposedCommandLine: "bun test", cwd: "/tmp/repo" },
        requestedInteraction: { runCommand: {} },
      },
    ]);
    expect(rcStatus.state).toBe("waiting");
    if (rcStatus.state === "waiting") {
      expect(rcStatus.pendingInteraction).toMatchObject({
        id: "agy-int-0",
        kind: "run_command",
        command: "bun test",
        canRespondRemotely: true,
      });
      const approveBody = buildAgyUserInteractionPayload({
        nativeId: "conv-rc",
        waiting: rcStatus,
        action: "approve",
      });
      expect(approveBody).toEqual({
        ok: true,
        body: {
          cascadeId: "conv-rc",
          interaction: {
            trajectoryId: "traj-rc",
            stepIndex: 0,
            runCommand: {
              confirm: true,
              proposedCommandLine: "bun test",
              submittedCommandLine: "bun test",
            },
          },
        },
      });
      const answerOnRc = buildAgyUserInteractionPayload({
        nativeId: "conv-rc",
        waiting: rcStatus,
        action: "answer",
        message: "yes",
      });
      expect(answerOnRc.ok).toBe(false);
    }

    // permission (file_edit classification + reject userDenyInstruction)
    const permStatus = parseAgyTrajectoryInteractionStatus(MOCK_DAEMON, "traj-perm", [
      {
        type: "CORTEX_STEP_TYPE_WRITE_TO_FILE",
        status: "CORTEX_STEP_STATUS_WAITING",
        writeToFile: { targetFileUri: "file:///tmp/repo/a.ts" },
        requestedInteraction: {
          permission: {
            resource: { action: "write_file", target: "/tmp/repo/a.ts" },
            actionDescription: "写入 /tmp/repo/a.ts",
          },
        },
      },
    ]);
    expect(permStatus.state).toBe("waiting");
    if (permStatus.state === "waiting") {
      expect(permStatus.pendingInteraction).toMatchObject({
        id: "agy-int-0",
        kind: "file_edit",
        filePath: "/tmp/repo/a.ts",
        canRespondRemotely: true,
      });
      const denyBody = buildAgyUserInteractionPayload({
        nativeId: "conv-perm",
        waiting: permStatus,
        action: "reject",
        message: "不要修改这个文件",
      });
      expect(denyBody).toEqual({
        ok: true,
        body: {
          cascadeId: "conv-perm",
          interaction: {
            trajectoryId: "traj-perm",
            stepIndex: 0,
            permission: {
              allow: false,
              scope: "PERMISSION_SCOPE_ONCE",
              userDenyInstruction: "不要修改这个文件",
            },
          },
        },
      });
    }

    // filePermission
    const fpStatus = parseAgyTrajectoryInteractionStatus(MOCK_DAEMON, "traj-fp", [
      {
        type: "CORTEX_STEP_TYPE_CODE_ACTION",
        status: "CORTEX_STEP_STATUS_WAITING",
        requestedInteraction: {
          filePermission: { absolutePathUri: "file:///etc/hosts" },
        },
      },
    ]);
    expect(fpStatus.state).toBe("waiting");
    if (fpStatus.state === "waiting") {
      expect(fpStatus.pendingInteraction.kind).toBe("file_edit");
      expect(fpStatus.pendingInteraction.filePath).toBe("/etc/hosts");
      const okFp = buildAgyUserInteractionPayload({
        nativeId: "conv-fp",
        waiting: fpStatus,
        action: "approve",
      });
      expect(okFp).toEqual({
        ok: true,
        body: {
          cascadeId: "conv-fp",
          interaction: {
            trajectoryId: "traj-fp",
            stepIndex: 0,
            filePermission: {
              allow: true,
              scope: "PERMISSION_SCOPE_ONCE",
              absolutePathUri: "file:///etc/hosts",
            },
          },
        },
      });
    }

    // mcp confirm-only interaction
    const mcpStatus = parseAgyTrajectoryInteractionStatus(MOCK_DAEMON, "traj-mcp", [
      {
        type: "CORTEX_STEP_TYPE_MCP_TOOL",
        status: "CORTEX_STEP_STATUS_WAITING",
        mcpTool: { serverName: "hq", toolCall: { name: "ssh_exec" } },
        requestedInteraction: { mcp: {} },
      },
    ]);
    expect(mcpStatus.state).toBe("waiting");
    if (mcpStatus.state === "waiting") {
      expect(mcpStatus.pendingInteraction.summary).toBe("MCP hq.ssh_exec");
      const okMcp = buildAgyUserInteractionPayload({
        nativeId: "conv-mcp",
        waiting: mcpStatus,
        action: "approve",
      });
      expect(okMcp).toEqual({
        ok: true,
        body: {
          cascadeId: "conv-mcp",
          interaction: {
            trajectoryId: "traj-mcp",
            stepIndex: 0,
            mcp: { confirm: true },
          },
        },
      });
    }
  });

  it("submits HandleCascadeUserInteraction over HTTP with x-codeium-csrf-token, ranks WAITING daemon highest, and rejects CANCELED/DONE/mismatch/no-daemon without calling SendUserCascadeMessage", async () => {
    const requests: Array<{ url: string; csrf: string | null; body: any }> = [];
    const daemonIdle: AgyLiveDaemon = { ...MOCK_DAEMON, httpPort: 42101, csrfToken: "tok-idle" };
    const daemonWaiting: AgyLiveDaemon = { ...MOCK_DAEMON, httpPort: 42102, csrfToken: "tok-wait" };

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      requests.push({ url, csrf: headers.get("x-codeium-csrf-token"), body });

      if (url.includes(":42101/") && url.endsWith("/GetCascadeTrajectory")) {
        return new Response("not found", { status: 404 });
      }
      if (url.includes(":42102/") && url.endsWith("/GetCascadeTrajectory")) {
        return new Response(
          JSON.stringify({
            trajectory: {
              trajectoryId: "traj-live-99",
              steps: [
                { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE" },
                { type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", status: "CORTEX_STEP_STATUS_DONE" },
                {
                  type: "CORTEX_STEP_TYPE_ASK_QUESTION",
                  status: "CORTEX_STEP_STATUS_WAITING",
                  requestedInteraction: {
                    askQuestion: {
                      questions: [
                        {
                          question: "选择部署环境？",
                          options: [
                            { id: "1", text: "Staging (Recommended)" },
                            { id: "2", text: "Production" },
                          ],
                          isMultiSelect: false,
                        },
                      ],
                    },
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes(":42102/") && url.endsWith("/HandleCascadeUserInteraction")) {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      throw new Error(`Unexpected RPC URL: ${url}`);
    }) as typeof fetch;

    // 1) Compatible with transcript PLANNER_RESPONSE step_index (agy-q-1 -> waiting stepIndex 2)
    const okRes = await respondAgyAskQuestionInteraction(
      {
        nativeId: "conv-live",
        action: "answer",
        interactionId: "agy-q-1",
        answers: { "选择部署环境？": "Staging" },
      },
      { daemons: [daemonIdle, daemonWaiting], fetchFn: mockFetch },
    );
    expect(okRes).toEqual({
      ok: true,
      driver: "local_rpc",
      resolved: true,
      interactionId: "agy-q-2",
      stepIndex: 2,
      interactionType: "askQuestion",
    });
    const submitCall = requests.find((r) => r.url.endsWith("/HandleCascadeUserInteraction"));
    expect(submitCall).toBeDefined();
    expect(submitCall!.csrf).toBe("tok-wait");
    expect(submitCall!.body.interaction.stepIndex).toBe(2);
    expect(submitCall!.body.interaction.askQuestion.responses[0].selectedOptionIds).toEqual(["1"]);
    expect(requests.some((r) => r.url.includes("SendUserCascadeMessage"))).toBe(false);

    // 2) Unrelated interactionId rejects with mismatch
    const mismatchRes = await respondAgyAskQuestionInteraction(
      {
        nativeId: "conv-live",
        action: "answer",
        interactionId: "agy-q-99",
        answers: ["Staging"],
      },
      { daemons: [daemonWaiting], fetchFn: mockFetch },
    );
    expect(mismatchRes.ok).toBe(false);
    expect(mismatchRes.reason).toBe("interaction_id_mismatch");
    expect(mismatchRes.error).toContain("agy-q-2");

    // 3) CANCELED / DONE step refuses and never sends SendUserCascadeMessage
    const canceledRequests: string[] = [];
    const canceledFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      canceledRequests.push(url);
      if (url.endsWith("/GetCascadeTrajectory")) {
        return new Response(
          JSON.stringify({
            trajectory: {
              trajectoryId: "traj-canceled",
              steps: [
                { type: "CORTEX_STEP_TYPE_ASK_QUESTION", status: "CORTEX_STEP_STATUS_CANCELED" },
              ],
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Should never call ${url}`);
    }) as typeof fetch;

    const staleRes = await respondAgyUserInteraction(
      { nativeId: "conv-stale", action: "answer", answers: ["Staging"] },
      { daemons: [daemonWaiting], fetchFn: canceledFetch },
    );
    expect(staleRes.ok).toBe(false);
    expect(staleRes.reason).toBe("not_waiting");
    expect(staleRes.error).toBe("该交互问题已完成或已取消，请刷新会话状态");
    expect(canceledRequests).toHaveLength(1);
    expect(canceledRequests[0]).toContain("/GetCascadeTrajectory");

    // 4) No active daemon returns clear error
    const noDaemonRes = await respondAgyUserInteraction(
      { nativeId: "conv-offline", action: "answer", answers: ["Staging"] },
      { daemons: [], fetchFn: canceledFetch },
    );
    expect(noDaemonRes.ok).toBe(false);
    expect(noDaemonRes.reason).toBe("no_daemon");

    // 5) getAgyCascadeTrajectory / getAgyPendingInteraction returns null cleanly on empty daemons
    expect(await getAgyCascadeTrajectory("conv-offline", { daemons: [] })).toBeNull();
    expect(await getAgyPendingInteraction("conv-offline", { daemons: [] })).toBeNull();
  });
});

describe("2. AGY zombie waiting_approval cleanup in readSession & targeted listSessions probing", () => {
  it("clears zombie CANCELED/DONE ask_question in readSession and only probes pending/running AGY sessions in listSessions (0 RPCs for offline history)", async () => {
    const dir = makeTmpDir("agy-zombie-cleanup-");
    const dbFile = join(dir, "sessions.db");
    const nowIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 48 * 3600_000).toISOString();

    const makeAgyTranscript = (convId: string, withAsk: boolean, iso: string) => {
      const logsDir = join(dir, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs");
      mkdirSync(logsDir, { recursive: true });
      const file = join(logsDir, "transcript.jsonl");
      const lines = [
        JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: iso,
          content: `<USER_REQUEST>Task ${convId.slice(0, 8)}</USER_REQUEST>`,
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: iso,
          content: withAsk ? "请选择方案" : "已完成任务",
          ...(withAsk
            ? {
                tool_calls: [
                  {
                    name: "ask_question",
                    args: {
                      questions: JSON.stringify([{ question: "选哪个方案？", options: ["方案 A", "方案 B"] }]),
                    },
                  },
                ],
              }
            : {}),
        }),
      ].join("\n");
      writeFileSync(file, lines, "utf8");
      return {
        source: "agy" as const,
        path: file,
        size: Buffer.byteLength(lines),
        mtimeMs: Date.parse(iso),
      };
    };

    const zombieId = "11111111-1111-4111-8111-111111111111";
    const activeWaitId = "22222222-2222-4222-8222-222222222222";
    const offlineIds = Array.from({ length: 12 }, (_, i) =>
      `33333333-3333-4333-8333-${String(i + 1).padStart(12, "0")}`,
    );

    const candidates = [
      makeAgyTranscript(zombieId, true, nowIso),
      makeAgyTranscript(activeWaitId, true, nowIso),
      ...offlineIds.map((id) => makeAgyTranscript(id, false, oldIso)),
    ];

    const db = new SessionDatabase(dbFile);
    await indexSessionCandidates(db, candidates, SESSION_PARSERS);
    db.close();

    const probedPendingIds: string[] = [];
    const bus = new MeshBus({
      dbPath: dbFile,
      takoHome: dir,
      agyRpc: {
        fetchLiveStates: async () =>
          new Map([
            [zombieId, { runState: "RUN_STATE_IDLE", updateTime: nowIso }],
            [activeWaitId, { runState: "RUN_STATE_IDLE", updateTime: nowIso }],
          ]),
        getConversationState: async (id) =>
          id === zombieId || id === activeWaitId
            ? { runState: "RUN_STATE_IDLE", updateTime: nowIso }
            : null,
        getPendingInteraction: async (id) => {
          probedPendingIds.push(id);
          if (id === zombieId) {
            return {
              state: "resolved",
              daemon: MOCK_DAEMON,
              trajectoryId: "traj-zombie",
              stepsCount: 3,
              lastAskStepIndex: 2,
              lastAskStatus: "CORTEX_STEP_STATUS_CANCELED",
            };
          }
          if (id === activeWaitId) {
            return {
              state: "waiting",
              daemon: MOCK_DAEMON,
              trajectoryId: "traj-active",
              stepIndex: 2,
              interactionType: "askQuestion",
              questions: [
                {
                  question: "选哪个方案？",
                  options: [
                    { id: "1", text: "方案 A" },
                    { id: "2", text: "方案 B" },
                  ],
                  isMultiSelect: false,
                },
              ],
              stepsCount: 3,
              pendingInteraction: {
                id: "agy-q-2",
                kind: "ask_question",
                toolName: "ask_question",
                summary: "选哪个方案？",
                questions: [{ question: "选哪个方案？", options: ["方案 A", "方案 B"] }],
                canRespondRemotely: true,
                createdAt: Date.now(),
              },
            };
          }
          return null;
        },
      },
    });
    (bus as any).lastRefreshAt = Date.now();

    // listSessions: zombie cleared, activeWait uses authoritative agy-q-2, offline 12 sessions get 0 trajectory RPCs!
    const views = await bus.listSessions({ client: "agy", limit: 30 });
    expect(views).toHaveLength(14);
    expect(probedPendingIds.sort()).toEqual([zombieId, activeWaitId].sort());

    const zombieView = views.find((v) => v.nativeId === zombieId)!;
    expect(zombieView.status).toBe("idle_online");
    expect(zombieView.pendingInteraction).toBeUndefined();
    expect(zombieView.lastTurnSummary?.stopReason).toBe("cancelled");

    const activeView = views.find((v) => v.nativeId === activeWaitId)!;
    expect(activeView.status).toBe("waiting_approval");
    expect(activeView.pendingInteraction?.id).toBe("agy-q-2");
    expect(activeView.pendingInteraction?.canRespondRemotely).toBe(true);

    // readSession on zombie session clears pendingInteraction and updates ask_question tool turn status
    const zombieRead = await bus.readSession({ sessionId: `agy:${zombieId}`, limit: 20 });
    expect(zombieRead.ok).toBe(true);
    expect(zombieRead.status).toBe("idle_online");
    expect(zombieRead.pendingInteraction).toBeUndefined();
    expect(zombieRead.lastTurnSummary?.stopReason).toBe("cancelled");
    const askTurn = zombieRead.turns.find((t) => t.tool?.toolName === "ask_question");
    expect(askTurn?.tool?.status).toBe("error");

    // readSession on active waiting session exposes authoritative agy-q-2
    const activeRead = await bus.readSession({ sessionId: `agy:${activeWaitId}`, limit: 20 });
    expect(activeRead.ok).toBe(true);
    expect(activeRead.status).toBe("waiting_approval");
    expect(activeRead.pendingInteraction?.id).toBe("agy-q-2");
  });
});

describe("3. tako mesh chat --model passthrough & CLI flag injection hardening", () => {
  it("parses --model / -m / stdinJson.model in parseMeshChatArgs and rejects flag injection / unsafe strings", () => {
    const fromStdin = parseMeshChatArgs(["--stdin-json", "--json"], {
      session_id: "codex:sess-1",
      message: "continue",
      model: " gpt-5.4 ",
    });
    expect(fromStdin.model).toBe("gpt-5.4");

    const fromFlag = parseMeshChatArgs([
      "--session",
      "grok:sess-2",
      "--message",
      "go",
      "--model",
      "tako/grok-4.6",
    ]);
    expect(fromFlag.model).toBe("tako/grok-4.6");

    const fromShortFlag = parseMeshChatArgs([
      "--session",
      "claude:sess-3",
      "--message",
      "go",
      "-m",
      "claude-opus-4-6",
    ]);
    expect(fromShortFlag.model).toBe("claude-opus-4-6");

    // Malicious / unsafe model inputs must throw
    for (const bad of [
      "--dangerously-skip-permissions",
      "-p",
      "gpt-5.4 --verbose",
      "gpt-5.4\n--help",
      "gpt-5.4;rm -rf /",
      "a".repeat(129),
    ]) {
      expect(() =>
        parseMeshChatArgs(["--session", "codex:s1", "--message", "hi", "--model", bad]),
      ).toThrow();
      expect(() =>
        parseMeshChatArgs(["--stdin-json"], { session_id: "codex:s1", message: "hi", model: bad }),
      ).toThrow();
    }
    expect(() =>
      parseMeshChatArgs(["--stdin-json"], { session_id: "codex:s1", message: "hi", model: 12345 }),
    ).toThrow();

    expect(validateMeshModelId("anthropic/claude-opus-4@20260101")).toEqual({
      ok: true,
      model: "anthropic/claude-opus-4@20260101",
    });
    expect(sanitizeCliResumeModel("--evil")).toBeUndefined();
    expect(sanitizeCliResumeModel("<synthetic>")).toBeUndefined();
    expect(sanitizeCliResumeModel("default")).toBeUndefined();
  });

  it("passes preferredModel cleanly to claude, workbuddy, codex (-m), grok (-m), pi (--model), and agy (--model) while blocking injected flags", () => {
    const fakeHome = makeTmpDir("resume-model-home-");
    mkdirSync(join(fakeHome, ".workbuddy"), { recursive: true });
    writeFileSync(
      join(fakeHome, ".workbuddy", "models.json"),
      JSON.stringify({ models: [{ id: "gpt-5.4" }, { id: "claude-sonnet-4-5" }] }),
      "utf8",
    );

    const mkSession = (source: UnifiedSession["source"], model?: string): UnifiedSession => ({
      key: `${source}:11111111-2222-4333-8444-555555555555`,
      nativeId: "11111111-2222-4333-8444-555555555555",
      source,
      cwd: fakeHome,
      updatedAt: Date.now(),
      model,
      userMessageCount: 1,
      assistantMessageCount: 1,
      preview: "hi",
      sourcePath: "",
      resumeCapability: "direct",
    });

    // Codex: -m <model> before `--`
    const codexCmd = buildHeadlessResumeCommand(mkSession("codex"), "next", {
      preferredModel: "gpt-5.4",
    });
    expect(codexCmd?.args).toEqual([
      "exec",
      "resume",
      "--skip-git-repo-check",
      "-m",
      "gpt-5.4",
      "--",
      "11111111-2222-4333-8444-555555555555",
      "next",
    ]);

    // Grok: -m <model>
    const grokCmd = buildHeadlessResumeCommand(mkSession("grok"), "next", {
      preferredModel: "tako/grok-4.6",
    });
    expect(grokCmd?.args).toEqual([
      "--resume",
      "11111111-2222-4333-8444-555555555555",
      "-m",
      "tako/grok-4.6",
      "-p",
      "next",
    ]);

    // Claude: --model <model>
    const claudeCmd = buildHeadlessResumeCommand(mkSession("claude", "claude-sonnet-4-5"), "next", {
      preferredModel: "claude-opus-4-6",
    });
    expect(claudeCmd?.args).toEqual([
      "--resume",
      "11111111-2222-4333-8444-555555555555",
      "--model",
      "claude-opus-4-6",
      "-p",
      "next",
    ]);

    // WorkBuddy: --model custom-local:gpt-5.4, and blocks injected preferredModel
    const wbCmd = buildHeadlessResumeCommand(mkSession("workbuddy", "claude-sonnet-4-5"), "next", {
      home: fakeHome,
      workbuddyCliEntry: "/fake/wb.mjs",
      preferredModel: "gpt-5.4",
    });
    expect(wbCmd?.args[wbCmd.args.indexOf("--model") + 1]).toBe("custom-local:gpt-5.4");

    const wbInjected = buildHeadlessResumeCommand(mkSession("workbuddy", "claude-sonnet-4-5"), "next", {
      home: fakeHome,
      workbuddyCliEntry: "/fake/wb.mjs",
      preferredModel: "--dangerously-skip-permissions",
    });
    expect(wbInjected?.args).not.toContain("--dangerously-skip-permissions");
    expect(wbInjected?.args[wbInjected.args.indexOf("--model") + 1]).toBe("custom-local:claude-sonnet-4-5");

    // Pi & Agy
    const piCmd = buildHeadlessResumeCommand(mkSession("pi"), "next", { preferredModel: "openai/gpt-5.4" });
    expect(piCmd?.args).toEqual([
      "--session",
      "11111111-2222-4333-8444-555555555555",
      "--model",
      "openai/gpt-5.4",
      "-p",
      "next",
    ]);
    const agyCmd = buildHeadlessResumeCommand(mkSession("agy"), "next", { preferredModel: "gemini-4-neon" });
    expect(agyCmd?.args).toEqual([
      "--conversation",
      "11111111-2222-4333-8444-555555555555",
      "--model",
      "gemini-4-neon",
      "-p",
      "next",
    ]);

    // Injected flag on codex/grok/pi/agy must never appear in args
    for (const src of ["codex", "grok", "pi", "agy"] as const) {
      const res = buildHeadlessResumeCommand(mkSession(src), "next", {
        preferredModel: "--dangerously-bypass-approvals-and-sandbox",
      });
      expect(res?.args).not.toContain("-m");
      expect(res?.args).not.toContain("--model");
      expect(res?.args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    }
  });

  it("rejects malicious model in MeshBus.chatSession and runMeshCommand chat, and exposes model on tako_session_chat MCP tool", async () => {
    const dir = makeTmpDir("chat-model-guard-");
    const bus = new MeshBus({ dbPath: join(dir, "sessions.db"), takoHome: dir });
    const badRes = await bus.chatSession({
      sessionId: "codex:any",
      message: "hi",
      model: "--dangerously-bypass-approvals-and-sandbox",
    });
    expect(badRes.ok).toBe(false);
    expect(badRes.error).toContain("'-'");

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => logs.push(a.map(String).join(" "));
    try {
      const code = await runMeshCommand([
        "chat",
        "--session",
        "codex:any",
        "--message",
        "hi",
        "--model",
        "--bad-flag",
        "--json",
      ]);
      expect(code).toBe(1);
    } finally {
      console.log = origLog;
    }
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]).ok).toBe(false);

    const chatTool = TAKO_MESH_MCP_TOOLS.find((t) => t.name === "tako_session_chat") as any;
    expect(chatTool?.inputSchema?.properties?.model?.type).toBe("string");
  });
});


describe("4. Review regressions (P0-1..3, P1-1..4, P2): indexing, strict optimistic lock, path guards, split-state & AGY model switch", () => {
  it("[P0-1, P0-2, P1-3] handles 1-based & 0-based multi-question Records without cross-talk, single-question array split, nested multi-question arrays, plain string answers, and \"0\" as writeInResponse", () => {
    const twoQs = [
      {
        question: "首选框架？",
        options: [
          { id: "1", text: "Next.js" },
          { id: "2", text: "Vite" },
        ],
        isMultiSelect: false,
      },
      {
        question: "需要哪些模块？",
        options: [
          { id: "1", text: "Auth" },
          { id: "2", text: "PWA" },
          { id: "3", text: "i18n" },
        ],
        isMultiSelect: true,
      },
    ];

    // P0-1: 1-based Record { "1": ..., "2": ... } must NOT map Q2 to key "1"
    const oneBased = buildAgyAskQuestionInteractionPayload({
      nativeId: "conv-p01",
      trajectoryId: "traj-p01",
      stepIndex: 2,
      questions: twoQs,
      action: "answer",
      answers: { "1": "Vite", "2": ["Auth", "PWA"] },
    });
    expect(oneBased.ok).toBe(true);
    if (oneBased.ok) {
      const resps = (oneBased.body.interaction.askQuestion as any).responses;
      expect(resps[0].selectedOptionIds).toEqual(["2"]);
      expect(resps[1].selectedOptionIds).toEqual(["1", "2"]);
    }

    // P0-1: 0-based Record { "0": ..., "1": ... } maps Q1->0 and Q2->1
    const zeroBased = buildAgyAskQuestionInteractionPayload({
      nativeId: "conv-p01",
      trajectoryId: "traj-p01",
      stepIndex: 2,
      questions: twoQs,
      action: "answer",
      answers: { "0": "Next.js", "1": ["i18n"] },
    });
    expect(zeroBased.ok).toBe(true);
    if (zeroBased.ok) {
      const resps = (zeroBased.body.interaction.askQuestion as any).responses;
      expect(resps[0].selectedOptionIds).toEqual(["1"]);
      expect(resps[1].selectedOptionIds).toEqual(["3"]);
    }

    // P0-2: "0" on 1-based options goes to writeInResponse rather than selecting option "1"
    const zeroWriteIn = buildAgyAskQuestionInteractionPayload({
      nativeId: "conv-p02",
      trajectoryId: "traj-p02",
      stepIndex: 2,
      questions: [twoQs[0]],
      action: "answer",
      answers: { "0": "0" },
    });
    expect(zeroWriteIn.ok).toBe(true);
    if (zeroWriteIn.ok) {
      const resp = (zeroWriteIn.body.interaction.askQuestion as any).responses[0];
      expect(resp.selectedOptionIds).toEqual([]);
      expect(resp.writeInResponse).toBe("0");
    }

    // P1-3: single-question single-select array preserves both option match and extra write-in note
    const singleSelectArr = buildAgyAskQuestionInteractionPayload({
      nativeId: "conv-p13a",
      trajectoryId: "traj-p13a",
      stepIndex: 2,
      questions: [twoQs[0]],
      action: "answer",
      answers: ["Next.js", "另外请开启 App Router"],
    });
    expect(singleSelectArr.ok).toBe(true);
    if (singleSelectArr.ok) {
      const resp = (singleSelectArr.body.interaction.askQuestion as any).responses[0];
      expect(resp.selectedOptionIds).toEqual(["1"]);
      expect(resp.writeInResponse).toBe("另外请开启 App Router");
    }

    // P1-3: multi-question nested array preserves sub-arrays without flattening to CSV strings
    const nestedMulti = buildAgyAskQuestionInteractionPayload({
      nativeId: "conv-p13b",
      trajectoryId: "traj-p13b",
      stepIndex: 2,
      questions: twoQs,
      action: "answer",
      answers: ["Vite", ["Auth", "i18n"]],
    });
    expect(nestedMulti.ok).toBe(true);
    if (nestedMulti.ok) {
      const resps = (nestedMulti.body.interaction.askQuestion as any).responses;
      expect(resps[0].selectedOptionIds).toEqual(["2"]);
      expect(resps[1].selectedOptionIds).toEqual(["1", "3"]);
    }

    // P1-3: parseMeshInteractArgs supports plain string stdin answers and nested arrays
    const plainStdin = parseMeshInteractArgs(["--stdin-json"], {
      session_id: "agy:s1",
      action: "answer",
      answers: "Next.js",
    });
    expect(plainStdin.answers).toBe("Next.js");

    const nestedStdin = parseMeshInteractArgs(["--stdin-json"], {
      session_id: "agy:s1",
      action: "answer",
      answers: ["Vite", ["Auth", "i18n"]],
    });
    expect(nestedStdin.answers).toEqual(["Vite", ["Auth", "i18n"]]);

    const nestedFlag = parseMeshInteractArgs([
      "--session",
      "agy:s1",
      "--action",
      "answer",
      '--answers=["Vite",["Auth","i18n"]]',
    ]);
    expect(nestedFlag.answers).toEqual(["Vite", ["Auth", "i18n"]]);
  });

  it("[P0-3] enforces strict prefix separation, blocks blind stepIndex-1 bypass, and selects the matching step across multiple WAITING interactions", async () => {
    const stepsWithUserBeforeAsk = [
      { type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", status: "CORTEX_STEP_STATUS_DONE" },
      { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE" },
      {
        type: "CORTEX_STEP_TYPE_ASK_QUESTION",
        status: "CORTEX_STEP_STATUS_WAITING",
        requestedInteraction: {
          askQuestion: {
            questions: [{ question: "Q?", options: [{ id: "1", text: "Yes" }], isMultiSelect: false }],
          },
        },
      },
    ];
    const parsedAsk = parseAgyTrajectoryInteractionStatus(MOCK_DAEMON, "traj-strict", stepsWithUserBeforeAsk);
    expect(parsedAsk.state).toBe("waiting");
    if (parsedAsk.state === "waiting") {
      // Blind stepIndex - 1 must be rejected because step 1 is USER_INPUT, not PLANNER_RESPONSE
      expect(isMatchingAgyInteractionId("agy-q-1", parsedAsk, stepsWithUserBeforeAsk)).toBe(false);
      // Intervening USER_INPUT between step 0 (PLANNER_RESPONSE) and step 2 (ASK_QUESTION) must also fail
      expect(isMatchingAgyInteractionId("agy-q-0", parsedAsk, stepsWithUserBeforeAsk)).toBe(false);
      // Wrong prefix (agy-int-2 for askQuestion) must fail
      expect(isMatchingAgyInteractionId("agy-int-2", parsedAsk, stepsWithUserBeforeAsk)).toBe(false);
      expect(isMatchingAgyInteractionId("agy-q-2", parsedAsk, stepsWithUserBeforeAsk)).toBe(true);
    }

    // Multiple concurrent WAITING steps: step 2 runCommand + step 4 askQuestion
    const multiWaitingSteps = [
      { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE" },
      { type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", status: "CORTEX_STEP_STATUS_DONE" },
      {
        type: "CORTEX_STEP_TYPE_RUN_COMMAND",
        status: "CORTEX_STEP_STATUS_WAITING",
        runCommand: { proposedCommandLine: "bun test" },
        requestedInteraction: { runCommand: {} },
      },
      { type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", status: "CORTEX_STEP_STATUS_DONE" },
      {
        type: "CORTEX_STEP_TYPE_ASK_QUESTION",
        status: "CORTEX_STEP_STATUS_WAITING",
        requestedInteraction: {
          askQuestion: {
            questions: [{ question: "继续吗？", options: [{ id: "1", text: "继续" }], isMultiSelect: false }],
          },
        },
      },
    ];
    const submittedBodies: any[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/GetCascadeTrajectory")) {
        return new Response(
          JSON.stringify({ trajectory: { trajectoryId: "traj-multi", steps: multiWaitingSteps } }),
          { status: 200 },
        );
      }
      if (url.endsWith("/HandleCascadeUserInteraction")) {
        submittedBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response("{}", { status: 200 });
      }
      throw new Error(`Unexpected ${url}`);
    }) as typeof fetch;

    // Cross-prefix agy-q-2 on runCommand must fail mismatch
    const wrongPrefix = await respondAgyUserInteraction(
      { nativeId: "conv-m", action: "approve", interactionId: "agy-q-2" },
      { daemons: [MOCK_DAEMON], fetchFn: mockFetch },
    );
    expect(wrongPrefix.ok).toBe(false);
    expect(wrongPrefix.reason).toBe("interaction_id_mismatch");

    // Targeting step 2 specifically via agy-int-2 selects runCommand even though step 4 is later
    const hitCmd = await respondAgyUserInteraction(
      { nativeId: "conv-m", action: "approve", interactionId: "agy-int-2" },
      { daemons: [MOCK_DAEMON], fetchFn: mockFetch },
    );
    expect(hitCmd).toMatchObject({ ok: true, stepIndex: 2, interactionId: "agy-int-2", interactionType: "runCommand" });
    expect(submittedBodies[0].interaction.runCommand.confirm).toBe(true);

    // Targeting step 4 via planner step 3 (agy-q-3) resolves askQuestion step 4
    const hitAsk = await respondAgyUserInteraction(
      { nativeId: "conv-m", action: "answer", interactionId: "agy-q-3", answers: ["继续"] },
      { daemons: [MOCK_DAEMON], fetchFn: mockFetch },
    );
    expect(hitAsk).toMatchObject({ ok: true, stepIndex: 4, interactionId: "agy-q-4", interactionType: "askQuestion" });
    expect(submittedBodies[1].interaction.askQuestion.responses[0].selectedOptionIds).toEqual(["1"]);
  });

  it("[P1-1] blocks path traversal and unsafe model prefixes across validateMeshModelId, parseMeshLaunchArgs, buildHeadlessLaunchCommand & launchMeshSession", async () => {
    const dir = makeTmpDir("launch-model-guard-");
    for (const bad of ["../../etc/passwd", "foo/../bar", "/etc/passwd", "./local", "a//b", ":leading", "--evil"]) {
      expect(validateMeshModelId(bad).ok).toBe(false);
      expect(() => parseMeshLaunchArgs(["--client", "claude", "--model", bad])).toThrow();
      expect(() => parseMeshLaunchArgs(["--stdin-json"], { client: "claude", model: bad })).toThrow();

      const cmd = buildHeadlessLaunchCommand("claude", "hi", bad);
      expect(cmd?.args).not.toContain("--model");
      expect(cmd?.args).not.toContain(bad);

      const res = await launchMeshSession({ client: "claude", cwd: dir, prompt: "hi", model: bad });
      expect(res.ok).toBe(false);
    }
  });

  it("[P1-2 & P2] prevents zombie waiting_approval split-state when live_sessions is stale and recognizes INTERRUPTED/HALTED as cancelled", () => {
    const session: UnifiedSession = {
      key: "agy:dead-wait",
      nativeId: "dead-wait",
      source: "agy",
      cwd: "/tmp",
      updatedAt: Date.now(),
      userMessageCount: 1,
      assistantMessageCount: 1,
      preview: "hi",
      sourcePath: "",
      resumeCapability: "direct",
    };
    const staleLive = {
      sessionKey: "agy:dead-wait",
      clientId: "agy",
      formFactor: "cli" as const,
      cwd: "/tmp",
      status: "waiting_approval" as const,
      heartbeatAt: Date.now(),
      meta: {},
    };

    const resolvedIdle = resolveSessionRuntimeState({
      session,
      live: staleLive,
      agyTrajectoryInteraction: {
        state: "resolved",
        daemon: MOCK_DAEMON,
        trajectoryId: "traj-halt",
        stepsCount: 3,
        lastAskStepIndex: 2,
        lastAskStatus: "CORTEX_STEP_STATUS_INTERRUPTED",
      },
      runtimeHint: {
        lastTurnSummary: { completedAt: Date.now(), toolCount: 1, stopReason: "waiting_approval" },
      },
      hasAgyDaemon: true,
    });
    expect(resolvedIdle.pendingInteraction).toBeUndefined();
    expect(resolvedIdle.status).toBe("idle_online");
    expect(resolvedIdle.lastTurnSummary?.stopReason).toBe("cancelled");

    const resolvedRunning = resolveSessionRuntimeState({
      session,
      live: staleLive,
      agyTrajectoryInteraction: {
        state: "resolved",
        daemon: MOCK_DAEMON,
        trajectoryId: "traj-done",
        stepsCount: 3,
        lastAskStepIndex: 2,
        lastAskStatus: "CORTEX_STEP_STATUS_DONE",
      },
      runtimeHint: { inFlightActivity: "正在执行 run_command: bun test" },
      hasAgyDaemon: true,
      fileMtimeMs: Date.now(),
    });
    expect(resolvedRunning.status).toBe("running");
  });

  it("[P1-4] normalizes models/ prefix for AGY resume and skips P1 SendUserCascadeMessage when explicitly switching model on an idle AGY session", async () => {
    const dir = makeTmpDir("agy-model-switch-");
    const agySession: UnifiedSession = {
      key: "agy:11111111-2222-4333-8444-555555555555",
      nativeId: "11111111-2222-4333-8444-555555555555",
      source: "agy",
      cwd: dir,
      model: "gemini-4-neon",
      updatedAt: Date.now(),
      userMessageCount: 1,
      assistantMessageCount: 1,
      preview: "hi",
      sourcePath: "",
      resumeCapability: "direct",
    };

    // normalizeAgyModelId strips models/ prefix and re-validates
    const normCmd = buildHeadlessResumeCommand(agySession, "hello", {
      preferredModel: "models/claude-opus-4-6",
    });
    expect(normCmd?.args).toEqual([
      "--conversation",
      "11111111-2222-4333-8444-555555555555",
      "--model",
      "claude-opus-4-6",
      "-p",
      "hello",
    ]);
    const badPrefixCmd = buildHeadlessResumeCommand(agySession, "hello", {
      preferredModel: "models/--evil",
    });
    expect(badPrefixCmd?.args).not.toContain("--model");

    // Idle AGY + explicit different model => skip P1 tryWakeAgyFn and fall through to P4 headless_resume
    let wakeCalls = 0;
    const switchIdleRes = await deliverMessageToSession({
      session: agySession,
      message: "switch model test",
      wait: false,
      takoHome: dir,
      preferredModel: "claude-opus-4-6",
      explicitModel: true,
      getAgyStateFn: async () => ({ runState: "RUN_STATE_IDLE" }),
      tryWakeAgyFn: async () => {
        wakeCalls++;
        return { ok: true, driver: "local_rpc" };
      },
    });
    expect(wakeCalls).toBe(0);
    expect(switchIdleRes.driver).toBe("headless_resume");

    // Busy AGY (RUN_STATE_RUNNING) => still uses P1 Local RPC instead of spawning concurrent resume
    const switchBusyRes = await deliverMessageToSession({
      session: agySession,
      message: "busy turn",
      wait: false,
      takoHome: dir,
      preferredModel: "claude-opus-4-6",
      explicitModel: true,
      getAgyStateFn: async () => ({ runState: "RUN_STATE_RUNNING" }),
      tryWakeAgyFn: async () => {
        wakeCalls++;
        return { ok: true, driver: "local_rpc" };
      },
    });
    expect(wakeCalls).toBe(1);
    expect(switchBusyRes).toEqual({ ok: true, driver: "local_rpc" });

    // Same model (no switch) => keeps fast P1 Local RPC
    const sameModelRes = await deliverMessageToSession({
      session: agySession,
      message: "same model",
      wait: false,
      takoHome: dir,
      preferredModel: "models/gemini-4-neon",
      explicitModel: true,
      tryWakeAgyFn: async () => {
        wakeCalls++;
        return { ok: true, driver: "local_rpc" };
      },
    });
    expect(wakeCalls).toBe(2);
    expect(sameModelRes).toEqual({ ok: true, driver: "local_rpc" });
  });
});
