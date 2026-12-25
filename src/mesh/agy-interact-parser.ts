import type { PendingInteraction, PendingInteractionKind } from "../sessions/types";
import type { AgyLiveDaemon } from "./live-probe";
import { singleLinePreview } from "./protocol";

export interface AgyAskQuestionOption {
  id: string;
  text: string;
}

export interface AgyAskQuestionItem {
  question: string;
  options: AgyAskQuestionOption[];
  isMultiSelect: boolean;
}

export type AgyInteractionType =
  | "askQuestion"
  | "runCommand"
  | "permission"
  | "filePermission"
  | "approvalInteraction"
  | "mcp"
  | "sendCommandInput"
  | "readUrlContent"
  | "openBrowserUrl"
  | "browserAction"
  | "runExtensionCode"
  | "executeBrowserJavascript"
  | "captureBrowserScreenshot"
  | "clickBrowserPixel"
  | "openBrowserSetup"
  | "confirmBrowserSetup"
  | "deploy"
  | "elicitation";

export interface AgyTrajectoryStep {
  type?: string;
  status?: string;
  requestedInteraction?: Record<string, any>;
  requested_interaction?: Record<string, any>;
  askQuestion?: { questions?: unknown[] };
  ask_question?: { questions?: unknown[] };
  runCommand?: { commandLine?: string; proposedCommandLine?: string; cwd?: string };
  run_command?: { command_line?: string; proposed_command_line?: string; cwd?: string };
  writeToFile?: { targetFileUri?: string };
  write_to_file?: { target_file_uri?: string };
  codeAction?: { actionSpec?: Record<string, any> };
  code_action?: { action_spec?: Record<string, any> };
  mcpTool?: { serverName?: string; toolCall?: { name?: string } };
  mcp_tool?: { server_name?: string; tool_call?: { name?: string } };
}

export interface AgyPendingWaitingDetail {
  state: "waiting";
  daemon: AgyLiveDaemon;
  trajectoryId: string;
  stepIndex: number;
  interactionType: AgyInteractionType;
  questions: AgyAskQuestionItem[];
  proposedCommandLine?: string;
  absolutePathUri?: string;
  stepsCount: number;
  pendingInteraction: PendingInteraction;
}

export interface AgyPendingResolvedDetail {
  state: "resolved";
  daemon: AgyLiveDaemon;
  trajectoryId: string;
  stepsCount: number;
  lastAskStepIndex?: number;
  lastAskStatus?: string;
}

export type AgyTrajectoryInteractionStatus = AgyPendingWaitingDetail | AgyPendingResolvedDetail;
export type AgyTrajectoryAskQuestionStatus = AgyTrajectoryInteractionStatus;

export const CONFIRM_ONLY_INTERACTIONS: ReadonlyArray<{
  camel: AgyInteractionType;
  snake: string;
  kind: PendingInteractionKind;
  toolName: string;
  defaultSummary: string;
}> = [
  { camel: "approvalInteraction", snake: "approval_interaction", kind: "permission", toolName: "approval", defaultSummary: "请求审批确认" },
  { camel: "mcp", snake: "mcp", kind: "permission", toolName: "mcp", defaultSummary: "请求调用 MCP 工具" },
  { camel: "sendCommandInput", snake: "send_command_input", kind: "run_command", toolName: "send_command_input", defaultSummary: "请求向终端发送输入" },
  { camel: "readUrlContent", snake: "read_url_content", kind: "permission", toolName: "read_url_content", defaultSummary: "请求读取网页内容" },
  { camel: "openBrowserUrl", snake: "open_browser_url", kind: "permission", toolName: "open_browser_url", defaultSummary: "请求打开浏览器页面" },
  { camel: "browserAction", snake: "browser_action", kind: "permission", toolName: "browser_action", defaultSummary: "请求执行浏览器操作" },
  { camel: "runExtensionCode", snake: "run_extension_code", kind: "permission", toolName: "run_extension_code", defaultSummary: "请求执行扩展代码" },
  { camel: "executeBrowserJavascript", snake: "execute_browser_javascript", kind: "permission", toolName: "execute_browser_javascript", defaultSummary: "请求在浏览器执行脚本" },
  { camel: "captureBrowserScreenshot", snake: "capture_browser_screenshot", kind: "permission", toolName: "capture_browser_screenshot", defaultSummary: "请求截取浏览器画面" },
  { camel: "clickBrowserPixel", snake: "click_browser_pixel", kind: "permission", toolName: "click_browser_pixel", defaultSummary: "请求点击浏览器坐标" },
  { camel: "openBrowserSetup", snake: "open_browser_setup", kind: "permission", toolName: "open_browser_setup", defaultSummary: "请求打开浏览器配置" },
  { camel: "confirmBrowserSetup", snake: "confirm_browser_setup", kind: "permission", toolName: "confirm_browser_setup", defaultSummary: "请求确认浏览器配置" },
];

function stripFileUriPrefix(uri?: string): string | undefined {
  if (!uri || !uri.trim()) return undefined;
  const trimmed = uri.trim();
  if (trimmed.startsWith("file://")) {
    try {
      return decodeURIComponent(trimmed.slice("file://".length));
    } catch {
      return trimmed.slice("file://".length);
    }
  }
  return trimmed;
}

export function normalizeAgyTrajectoryQuestions(rawQuestions: unknown): AgyAskQuestionItem[] {
  if (!Array.isArray(rawQuestions)) return [];
  const out: AgyAskQuestionItem[] = [];
  for (const item of rawQuestions) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const question = typeof obj.question === "string" ? obj.question.trim() : "";
    if (!question) continue;
    const rawOptions = Array.isArray(obj.options) ? obj.options : [];
    const options: AgyAskQuestionOption[] = [];
    for (let i = 0; i < rawOptions.length; i++) {
      const opt = rawOptions[i];
      if (typeof opt === "string" && opt.trim()) {
        options.push({ id: String(i + 1), text: opt.trim() });
      } else if (opt && typeof opt === "object") {
        const rec = opt as Record<string, unknown>;
        const rawText = rec.text ?? rec.label;
        const text = typeof rawText === "string" ? rawText.trim() : "";
        if (!text) continue;
        const rawId = rec.id;
        const id =
          typeof rawId === "string" && rawId.trim()
            ? rawId.trim()
            : typeof rawId === "number" && Number.isFinite(rawId)
              ? String(rawId)
              : String(i + 1);
        options.push({ id, text });
      }
    }
    const isMultiSelect = Boolean(
      obj.isMultiSelect === true ||
        obj.is_multi_select === true ||
        obj.multiSelect === true ||
        obj.multi_select === true,
    );
    out.push({ question, options, isMultiSelect });
  }
  return out;
}

function getStepCommandLine(step: AgyTrajectoryStep): string | undefined {
  const rc = (step.runCommand ?? step.run_command) as Record<string, unknown> | undefined;
  if (!rc) return undefined;
  const raw = rc.proposedCommandLine ?? rc.proposed_command_line ?? rc.commandLine ?? rc.command_line;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function getStepTargetFilePath(step: AgyTrajectoryStep): string | undefined {
  const wf = (step.writeToFile ?? step.write_to_file) as Record<string, unknown> | undefined;
  const uri = wf?.targetFileUri ?? wf?.target_file_uri;
  if (typeof uri === "string" && uri.trim()) return stripFileUriPrefix(uri);
  const ca = (step.codeAction ?? step.code_action) as Record<string, unknown> | undefined;
  const spec = (ca?.actionSpec ?? ca?.action_spec) as Record<string, unknown> | undefined;
  const pathVal = spec?.targetFileUri ?? spec?.target_file_uri ?? spec?.filePath ?? spec?.file_path ?? spec?.path;
  return typeof pathVal === "string" && pathVal.trim() ? stripFileUriPrefix(pathVal) : undefined;
}

function parseWaitingStepInteraction(
  step: AgyTrajectoryStep,
  stepIndex: number,
  daemon: AgyLiveDaemon,
  trajectoryId: string,
  stepsCount: number,
): AgyPendingWaitingDetail | null {
  const req = step.requestedInteraction ?? step.requested_interaction;
  const askSpec =
    req?.askQuestion ??
    req?.ask_question ??
    (step.type === "CORTEX_STEP_TYPE_ASK_QUESTION" ? (step.askQuestion ?? step.ask_question) : undefined);

  if (askSpec !== undefined || step.type === "CORTEX_STEP_TYPE_ASK_QUESTION") {
    const questions = normalizeAgyTrajectoryQuestions(askSpec?.questions);
    const firstQuestion = questions[0]?.question || "需要回答问题";
    return {
      state: "waiting",
      daemon,
      trajectoryId,
      stepIndex,
      interactionType: "askQuestion",
      questions,
      stepsCount,
      pendingInteraction: {
        id: `agy-q-${stepIndex}`,
        kind: "ask_question",
        toolName: "ask_question",
        summary: singleLinePreview(firstQuestion, 160),
        questions: questions.map((q) => ({
          question: q.question,
          options: q.options.map((opt) => opt.text),
          ...(q.isMultiSelect ? { multiSelect: true } : {}),
        })),
        canRespondRemotely: true,
        createdAt: Date.now(),
      },
    };
  }

  if (!req || typeof req !== "object") return null;

  if (req.runCommand !== undefined || req.run_command !== undefined) {
    const cmdLine = getStepCommandLine(step);
    return {
      state: "waiting",
      daemon,
      trajectoryId,
      stepIndex,
      interactionType: "runCommand",
      questions: [],
      proposedCommandLine: cmdLine,
      stepsCount,
      pendingInteraction: {
        id: `agy-int-${stepIndex}`,
        kind: "run_command",
        toolName: "run_command",
        summary: singleLinePreview(cmdLine || "请求执行命令", 160),
        ...(cmdLine ? { command: cmdLine } : {}),
        canRespondRemotely: true,
        createdAt: Date.now(),
      },
    };
  }

  const permSpec = req.permission;
  if (permSpec && typeof permSpec === "object") {
    const resource = permSpec.resource && typeof permSpec.resource === "object" ? permSpec.resource : {};
    const actionStr = typeof resource.action === "string" ? resource.action.trim() : "";
    const targetStr = typeof resource.target === "string" ? resource.target.trim() : "";
    const rawDesc = permSpec.actionDescription ?? permSpec.action_description;
    const actionDesc = typeof rawDesc === "string" ? rawDesc.trim() : "";
    const reason = typeof permSpec.reason === "string" ? permSpec.reason.trim() : "";
    const workflow = permSpec.workflowCall ?? permSpec.workflow_call;
    const toolName =
      (workflow && typeof (workflow.toolName ?? workflow.tool_name) === "string"
        ? String(workflow.toolName ?? workflow.tool_name).trim()
        : "") ||
      actionStr ||
      "permission";

    const stepCmd = getStepCommandLine(step);
    const stepFile = getStepTargetFilePath(step);
    let kind: PendingInteractionKind = "permission";
    let command: string | undefined;
    let filePath: string | undefined;
    if (
      step.type === "CORTEX_STEP_TYPE_RUN_COMMAND" ||
      Boolean(stepCmd) ||
      /^(run_command|exec|command|shell)/i.test(actionStr)
    ) {
      kind = "run_command";
      command = stepCmd || targetStr || undefined;
    } else if (
      step.type === "CORTEX_STEP_TYPE_WRITE_TO_FILE" ||
      step.type === "CORTEX_STEP_TYPE_CODE_ACTION" ||
      Boolean(stepFile) ||
      /^(write|edit|file|create|delete|modify)/i.test(actionStr)
    ) {
      kind = "file_edit";
      filePath = stepFile || stripFileUriPrefix(targetStr) || undefined;
    }

    const summary = singleLinePreview(
      actionDesc ||
        command ||
        (filePath ? `${toolName} ${filePath}` : "") ||
        (actionStr && targetStr ? `${actionStr}: ${targetStr}` : targetStr || reason || "请求权限确认"),
      160,
    );
    return {
      state: "waiting",
      daemon,
      trajectoryId,
      stepIndex,
      interactionType: "permission",
      questions: [],
      ...(command ? { proposedCommandLine: command } : {}),
      stepsCount,
      pendingInteraction: {
        id: `agy-int-${stepIndex}`,
        kind,
        toolName,
        summary,
        ...(command ? { command } : {}),
        ...(filePath ? { filePath } : {}),
        canRespondRemotely: true,
        createdAt: Date.now(),
      },
    };
  }

  const filePermSpec = req.filePermission ?? req.file_permission;
  if (filePermSpec && typeof filePermSpec === "object") {
    const rawUri = filePermSpec.absolutePathUri ?? filePermSpec.absolute_path_uri;
    const absolutePathUri = typeof rawUri === "string" && rawUri.trim() ? rawUri.trim() : undefined;
    const filePath = stripFileUriPrefix(absolutePathUri) ?? getStepTargetFilePath(step);
    return {
      state: "waiting",
      daemon,
      trajectoryId,
      stepIndex,
      interactionType: "filePermission",
      questions: [],
      ...(absolutePathUri ? { absolutePathUri } : {}),
      stepsCount,
      pendingInteraction: {
        id: `agy-int-${stepIndex}`,
        kind: "file_edit",
        toolName: "file_permission",
        summary: singleLinePreview(filePath ? `请求访问文件: ${filePath}` : "请求文件权限", 160),
        ...(filePath ? { filePath } : {}),
        canRespondRemotely: true,
        createdAt: Date.now(),
      },
    };
  }

  for (const specDef of CONFIRM_ONLY_INTERACTIONS) {
    if (req[specDef.camel] !== undefined || req[specDef.snake] !== undefined) {
      const stepCmd = getStepCommandLine(step);
      const stepFile = getStepTargetFilePath(step);
      let kind = specDef.kind;
      let toolName = specDef.toolName;
      let summary = specDef.defaultSummary;
      if (specDef.camel === "approvalInteraction") {
        if (stepCmd || step.type === "CORTEX_STEP_TYPE_RUN_COMMAND") {
          kind = "run_command";
          toolName = "run_command";
          summary = stepCmd || "请求执行命令";
        } else if (stepFile || step.type === "CORTEX_STEP_TYPE_WRITE_TO_FILE" || step.type === "CORTEX_STEP_TYPE_CODE_ACTION") {
          kind = "file_edit";
          toolName = "edit_file";
          summary = stepFile ? `编辑文件: ${stepFile}` : "请求修改文件";
        }
      } else if (specDef.camel === "mcp") {
        const mcpObj = (step.mcpTool ?? step.mcp_tool) as Record<string, any> | undefined;
        const server = mcpObj?.serverName ?? mcpObj?.server_name;
        const callName = (mcpObj?.toolCall ?? mcpObj?.tool_call)?.name;
        if (server && callName) {
          toolName = String(callName);
          summary = `MCP ${server}.${callName}`;
        } else if (callName) {
          toolName = String(callName);
          summary = `MCP ${callName}`;
        }
      }
      return {
        state: "waiting",
        daemon,
        trajectoryId,
        stepIndex,
        interactionType: specDef.camel,
        questions: [],
        ...(stepCmd ? { proposedCommandLine: stepCmd } : {}),
        stepsCount,
        pendingInteraction: {
          id: `agy-int-${stepIndex}`,
          kind,
          toolName,
          summary: singleLinePreview(summary, 160),
          ...(kind === "run_command" && stepCmd ? { command: stepCmd } : {}),
          ...(kind === "file_edit" && stepFile ? { filePath: stepFile } : {}),
          canRespondRemotely: true,
          createdAt: Date.now(),
        },
      };
    }
  }

  if (req.deploy !== undefined || req.elicitation !== undefined) {
    const isDeploy = req.deploy !== undefined;
    return {
      state: "waiting",
      daemon,
      trajectoryId,
      stepIndex,
      interactionType: isDeploy ? "deploy" : "elicitation",
      questions: [],
      stepsCount,
      pendingInteraction: {
        id: `agy-int-${stepIndex}`,
        kind: "permission",
        toolName: isDeploy ? "deploy" : "elicitation",
        summary: isDeploy
          ? "请求部署确认（请在桌面端完成）"
          : singleLinePreview(String(req.elicitation?.message || "请求补充交互信息（请在桌面端完成）"), 160),
        canRespondRemotely: false,
        createdAt: Date.now(),
      },
    };
  }

  return null;
}

/**
 * Strict optimistic-lock check between caller `interactionId` and a WAITING trajectory step.
 * - Enforces prefix separation (`agy-q-*` for askQuestion only; `agy-int-*` for non-askQuestion only).
 * - For `askQuestion`, permits transcript-derived `agy-q-${plannerIdx}` ONLY when `steps[plannerIdx]`
 *   is actually `CORTEX_STEP_TYPE_PLANNER_RESPONSE` with no intervening ASK_QUESTION / PLANNER_RESPONSE / USER_INPUT.
 */
export function isMatchingAgyInteractionId(
  requestedId: string | undefined,
  waiting: AgyPendingWaitingDetail,
  steps: AgyTrajectoryStep[],
): boolean {
  if (!requestedId || !requestedId.trim()) return true;
  const trimmed = requestedId.trim();
  if (trimmed === waiting.pendingInteraction.id) return true;

  if (waiting.interactionType === "askQuestion") {
    const m = trimmed.match(/^agy-q-(\d+)$/);
    if (!m) return false;
    const reqIdx = Number.parseInt(m[1], 10);
    if (!Number.isFinite(reqIdx)) return false;
    if (reqIdx === waiting.stepIndex) return true;
    if (
      reqIdx >= 0 &&
      reqIdx < waiting.stepIndex &&
      steps[reqIdx]?.type === "CORTEX_STEP_TYPE_PLANNER_RESPONSE"
    ) {
      for (let i = reqIdx + 1; i < waiting.stepIndex; i++) {
        const t = steps[i]?.type;
        if (
          t === "CORTEX_STEP_TYPE_ASK_QUESTION" ||
          t === "CORTEX_STEP_TYPE_PLANNER_RESPONSE" ||
          t === "CORTEX_STEP_TYPE_USER_INPUT"
        ) {
          return false;
        }
      }
      return true;
    }
    return false;
  }

  const m = trimmed.match(/^agy-int-(\d+)$/);
  if (!m) return false;
  const reqIdx = Number.parseInt(m[1], 10);
  return Number.isFinite(reqIdx) && reqIdx === waiting.stepIndex;
}

export function collectAgyWaitingInteractions(
  daemon: AgyLiveDaemon,
  trajectoryId: string,
  steps: AgyTrajectoryStep[],
): {
  waitingItems: AgyPendingWaitingDetail[];
  lastAskStepIndex?: number;
  lastAskStatus?: string;
} {
  const waitingItems: AgyPendingWaitingDetail[] = [];
  let lastAskStepIndex: number | undefined;
  let lastAskStatus: string | undefined;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== "object") continue;
    const status = typeof step.status === "string" ? step.status.trim().toUpperCase() : "";
    const hasRequested = Boolean(step.requestedInteraction || step.requested_interaction);
    const isAskStep = step.type === "CORTEX_STEP_TYPE_ASK_QUESTION";

    if (isAskStep) {
      lastAskStepIndex = i;
      lastAskStatus = status || undefined;
    }

    if (status === "CORTEX_STEP_STATUS_WAITING" && (isAskStep || hasRequested)) {
      const parsed = parseWaitingStepInteraction(step, i, daemon, trajectoryId, steps.length);
      if (parsed) waitingItems.push(parsed);
    }
  }
  return { waitingItems, lastAskStepIndex, lastAskStatus };
}

export function parseAgyTrajectoryInteractionStatus(
  daemon: AgyLiveDaemon,
  trajectoryId: string,
  steps: AgyTrajectoryStep[],
  preferred?: number | string,
): AgyTrajectoryInteractionStatus {
  const { waitingItems, lastAskStepIndex, lastAskStatus } = collectAgyWaitingInteractions(
    daemon,
    trajectoryId,
    steps,
  );

  if (waitingItems.length > 0) {
    if (typeof preferred === "string" && preferred.trim()) {
      const matched = waitingItems.find((w) => isMatchingAgyInteractionId(preferred, w, steps));
      if (matched) return matched;
    } else if (typeof preferred === "number") {
      const matched = waitingItems.find((w) => w.stepIndex === preferred);
      if (matched) return matched;
    }
    return waitingItems[waitingItems.length - 1];
  }

  return {
    state: "resolved",
    daemon,
    trajectoryId,
    stepsCount: steps.length,
    ...(lastAskStepIndex !== undefined ? { lastAskStepIndex } : {}),
    ...(lastAskStatus ? { lastAskStatus } : {}),
  };
}

export const parseAgyTrajectoryAskQuestionStatus = parseAgyTrajectoryInteractionStatus;
