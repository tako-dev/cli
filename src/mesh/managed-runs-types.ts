import type { ParsedSessionMessage, SessionRuntimeHint } from "../sessions/types";
import type { LaunchFormMode } from "./launcher";

export type ManagedRunStatus = "starting" | "running" | "done" | "error" | "cancelled";

export interface ManagedRunMeta {
  sessionKey: string;
  client: string;
  cwd: string;
  prompt: string;
  title: string;
  model?: string;
  cmd: string;
  args: string[];
  workerPid?: number;
  childPid?: number;
  status: ManagedRunStatus;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  exitCode?: number;
  error?: string;
  aliasedSessionKey?: string;
  /** Original pre-alias sessionKey (set on alias mirror files so updates sync both ways). */
  primarySessionKey?: string;
  /** Explicit stream path shared between primary and aliased metadata files. */
  streamPath?: string;
  worktreeCreated?: boolean;
  branchName?: string;
  repoRoot?: string;
  baseCommit?: string;
  takoHome?: string;
  dbPath?: string;
  preAssignedId?: string;
  mode?: LaunchFormMode;
  timeoutMs?: number;
}

export type ManagedStreamEvent =
  | { type: "user"; text: string; ts: number }
  | { type: "assistant_delta"; text: string; ts: number }
  | { type: "assistant"; text: string; model?: string; messageId?: string; partial?: boolean; ts: number }
  | {
      type: "tool_start";
      callId?: string;
      toolName: string;
      summary: string;
      argsPreview?: string;
      ts: number;
    }
  | {
      type: "tool_done";
      callId?: string;
      toolName: string;
      status: "done" | "error";
      outputPreview?: string;
      exitCode?: number;
      ts: number;
    }
  | { type: "status"; activity: string; ts: number }
  | { type: "session_alias"; realSessionKey: string; ts: number }
  | { type: "error"; message: string; ts: number }
  | { type: "done"; replyText?: string; exitCode: number; ts: number };

export type ManagedWorkerSpawner = (
  runFilePath: string,
  meta: ManagedRunMeta,
) => { pid?: number };

export interface SpawnManagedRunOptions {
  client: string;
  cwd: string;
  prompt: string;
  model?: string;
  cmd: string;
  args: string[];
  sessionKeyPrefix: string;
  preAssignedId?: string;
  mode?: LaunchFormMode;
  worktreeCreated?: boolean;
  branchName?: string;
  repoRoot?: string;
  baseCommit?: string;
  timeoutMs?: number;
  takoHome?: string;
  dbPath?: string;
  idWaitMs?: number;
  workerSpawner?: ManagedWorkerSpawner;
}

export interface ManagedRunTurnsResult {
  meta: ManagedRunMeta;
  turns: ParsedSessionMessage[];
  runtimeHint: SessionRuntimeHint;
  isActive: boolean;
  /** Lowest ordinal of an in-flight streaming assistant or running tool turn when active. */
  firstMutableOrdinal?: number;
}

export interface ManagedWorkerOptions {
  /** Override post-exit index refresh (used in unit tests to avoid scanning real homedir). */
  refreshIndexFn?: (dbPath: string) => Promise<void>;
  /** Override heartbeat interval ms (default 10_000). */
  heartbeatIntervalMs?: number;
  /** Override live activity throttle ms (default 250). */
  activityThrottleMs?: number;
  /** Override SIGINT->SIGTERM escalation delay ms (default 1_500). */
  cancelTermDelayMs?: number;
  /** Override SIGTERM->SIGKILL escalation delay ms (default 3_000). */
  cancelKillDelayMs?: number;
  /** Override grace wait after child `exit` when a grandchild holds stdout/stderr FDs (default 1_500). */
  exitCloseGraceMs?: number;
}

export const MAX_SAFE_RUN_ID_LEN = 96;
export const RUN_RETENTION_MS = 24 * 60 * 60_000;
export const RECENT_COMPLETED_WINDOW_MS = 15 * 60_000;
export const STARTING_GRACE_MS = 15_000;
export const HEARTBEAT_INTERVAL_MS = 10_000;
export const ACTIVITY_THROTTLE_MS = 250;
export const DEFAULT_MANAGED_TIMEOUT_MS = 30 * 60_000;
export const DEFAULT_CANCEL_TERM_DELAY_MS = 1_500;
export const DEFAULT_CANCEL_KILL_DELAY_MS = 3_000;
export const DEFAULT_EXIT_CLOSE_GRACE_MS = 1_500;
export const MAX_RAW_STDOUT_BYTES = 4 * 1024 * 1024;
export const MAX_RAW_STDERR_BYTES = 64 * 1024;
export const WIN_BUNFS_RE = /^(?:[a-zA-Z]:)?[\\/]+~BUN[\\/]/i;
export const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
export const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
export const ANSI_SINGLE_RE = /\x1b[@-Z\\-_]/g;
export const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
