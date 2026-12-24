import type {
  LastTurnStopReason,
  LastTurnSummary,
  LiveSessionStatus,
  PendingInteraction,
  PendingInteractionKind,
  PendingInteractionQuestion,
  SessionRuntimeHint,
  ToolPermissionDecision,
  ToolStepMeta,
  ToolStepStatus,
} from "../mesh/protocol";

export type {
  LastTurnStopReason,
  LastTurnSummary,
  LiveSessionStatus,
  PendingInteraction,
  PendingInteractionKind,
  PendingInteractionQuestion,
  SessionRuntimeHint,
  ToolPermissionDecision,
  ToolStepMeta,
  ToolStepStatus,
};

export type NativeSessionSource =
  | "claude"
  | "codex"
  | "gemini"
  | "grok"
  | "pi"
  | "agy"
  | "workbuddy"
  | "dsh-tako"
  | "traex"
  | "cursor"
  | "vscode"
  | "cline"
  | "roo"
  | "windsurf"
  | "kiro";

export const NATIVE_SESSION_SOURCES: NativeSessionSource[] = [
  "claude",
  "codex",
  "gemini",
  "grok",
  "pi",
  "agy",
  "workbuddy",
  "dsh-tako",
  "traex",
  "cursor",
  "vscode",
  "cline",
  "roo",
  "windsurf",
  "kiro",
];

export function isNativeSessionSource(value: string): value is NativeSessionSource {
  return (NATIVE_SESSION_SOURCES as string[]).includes(value);
}

export function sessionSourceLabel(source: NativeSessionSource): string {
  if (source === "claude") return "Claude";
  if (source === "codex") return "Codex";
  if (source === "grok") return "Grok";
  if (source === "pi") return "Pi";
  if (source === "agy") return "Antigravity";
  if (source === "workbuddy") return "WorkBuddy";
  if (source === "dsh-tako") return "DSH Tako";
  if (source === "traex") return "Trae";
  if (source === "cursor") return "Cursor";
  if (source === "vscode") return "VS Code";
  if (source === "cline") return "Cline";
  if (source === "roo") return "Roo Code";
  if (source === "windsurf") return "Windsurf";
  if (source === "kiro") return "Kiro";
  return "Gemini";
}

export function sessionSourceColor(source: NativeSessionSource): string {
  if (source === "claude") return "magenta";
  if (source === "codex") return "blue";
  if (source === "grok") return "white";
  if (source === "pi") return "magenta";
  if (source === "agy") return "green";
  if (source === "workbuddy") return "yellow";
  if (source === "dsh-tako") return "cyan";
  if (source === "traex") return "blue";
  if (source === "cursor") return "cyan";
  if (source === "vscode") return "blue";
  if (source === "cline") return "green";
  if (source === "roo") return "magenta";
  if (source === "windsurf") return "cyan";
  if (source === "kiro") return "yellow";
  return "cyan";
}

export interface LiveSessionRecord {
  sessionKey: string;
  clientId: string;
  formFactor: "cli" | "ide";
  pid?: number;
  ppid?: number;
  cwd?: string;
  gitRemote?: string;
  gitOrg?: string;
  rpcEndpoint?: string;
  ptySocket?: string;
  status: LiveSessionStatus;
  heartbeatAt: number;
  meta?: Record<string, unknown>;
}

export type ResumeCapability = "direct" | "partial" | "unsupported";

export interface UnifiedSession {
  key: string;
  nativeId: string;
  source: NativeSessionSource;
  title?: string;
  cwd?: string;
  projectName?: string;
  createdAt?: number;
  updatedAt: number;
  model?: string;
  userMessageCount: number;
  assistantMessageCount: number;
  preview: string;
  sourcePath: string;
  resumeCapability: ResumeCapability;
  resumeHint?: string;
}

export type SessionMessageRole = "user" | "assistant" | "tool" | "reasoning" | "system" | "other";

export interface ParsedSessionMessage {
  ordinal: number;
  role: SessionMessageRole;
  timestamp?: number;
  text: string;
  tool?: ToolStepMeta;
  defaultSearchable: boolean;
  deepSearchable: boolean;
}

export interface ParsedNativeSession {
  session: UnifiedSession;
  messages: ParsedSessionMessage[];
  parserVersion: number;
  runtimeHint?: SessionRuntimeHint;
}
