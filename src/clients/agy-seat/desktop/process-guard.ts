import { execFileSync } from "node:child_process";
import type { DesktopBinaryFlavor } from "../platform";
import { isPidAlive } from "../session";

const PS_CMD_TIMEOUT_MS = 3000;
const GRACEFUL_TERM_TIMEOUT_MS = 4000;
const FORCE_KILL_WAIT_MS = 1000;
const POLL_INTERVAL_MS = 100;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

function isExcludedCommandLine(cmdLine: string): boolean {
  if (cmdLine.includes("--type=")) return true;
  if (cmdLine.includes("--ms-enable-electron-run-as-node")) return true;
  if (cmdLine.includes("ELECTRON_RUN_AS_NODE")) return true;
  if (cmdLine.includes("/resources/app/out/cli.js") || cmdLine.includes("\\resources\\app\\out\\cli.js")) return true;
  if (/\bagy-seat-runtime\b/i.test(cmdLine)) return true;
  if (cmdLine.includes(" seat start ")) return true;
  if (cmdLine.includes("Helper (") || cmdLine.includes("Helper.app")) return true;
  const firstToken = cmdLine.trim().split(/\s+/, 1)[0] ?? "";
  if (/(?:^|[/\\])tako(?:\.exe|\.cmd)?$/i.test(firstToken)) return true;
  return false;
}

function normalizeComparablePath(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function extractExecutableFromCmdLine(cmdLine: string, binPath?: string): string {
  const trimmed = cmdLine.trim();
  if (!trimmed) return "";

  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0]!;
    const endIdx = trimmed.indexOf(quote, 1);
    if (endIdx > 1) {
      return trimmed.slice(1, endIdx);
    }
  }

  const trimmedBin = binPath?.trim();
  if (trimmedBin && trimmed.toLowerCase().startsWith(trimmedBin.toLowerCase())) {
    const nextChar = trimmed[trimmedBin.length];
    if (nextChar === undefined || /\s/.test(nextChar)) {
      return trimmed.slice(0, trimmedBin.length);
    }
  }

  const macAppMatch = trimmed.match(
    /^((?:\/|~\/)(?:(?!\s\/|\s-).)*?\.app\/Contents\/MacOS\/(?:Antigravity IDE|Antigravity|Electron))(?=\s|$)/i,
  );
  if (macAppMatch?.[1]) return macAppMatch[1];

  const linuxOptMatch = trimmed.match(/^(\/opt\/Antigravity IDE\/antigravity-ide)(?=\s|$)/i);
  if (linuxOptMatch?.[1]) return linuxOptMatch[1];

  const winExeMatch = trimmed.match(
    /^([A-Za-z]:\\(?:(?!\s[A-Za-z]:\\|\s-).)*?\\(?:Antigravity IDE|Antigravity)\.exe)(?=\s|$)/i,
  );
  if (winExeMatch?.[1]) return winExeMatch[1];

  return trimmed.split(/\s+/, 1)[0] ?? "";
}

function matchesDesktopExecutable(
  exe: string,
  flavor: DesktopBinaryFlavor,
  binPath?: string,
): boolean {
  if (!exe) return false;
  if (binPath?.trim() && normalizeComparablePath(exe) === normalizeComparablePath(binPath)) {
    return true;
  }

  const exeLower = exe.trim().toLowerCase();
  if (flavor === "antigravity-ide") {
    return (
      exeLower.endsWith("/antigravity ide.app/contents/macos/electron") ||
      exeLower.endsWith("/antigravity ide.app/contents/macos/antigravity ide") ||
      /(?:^|\/)antigravity-ide$/.test(exeLower) ||
      exeLower.endsWith("\\antigravity ide.exe") ||
      exeLower.endsWith("/antigravity ide.exe")
    );
  }

  if (exeLower.includes("antigravity ide") || exeLower.includes("antigravity-ide")) {
    return false;
  }
  return (
    exeLower.endsWith("/antigravity.app/contents/macos/antigravity") ||
    exeLower.endsWith("/antigravity/antigravity") ||
    exeLower === "antigravity" ||
    exeLower.endsWith("\\antigravity.exe") ||
    exeLower.endsWith("/antigravity.exe")
  );
}

function filterRootCandidatePids(candidates: Array<{ pid: number; ppid: number }>): number[] {
  const candidatePidSet = new Set(candidates.map((c) => c.pid));
  return candidates
    .filter((c) => !(c.ppid > 0 && candidatePidSet.has(c.ppid)))
    .map((c) => c.pid);
}

export function parsePosixDesktopMainPids(
  psOutput: string,
  flavor: DesktopBinaryFlavor,
  opts?: { binPath?: string; selfPid?: number; selfPpid?: number },
): number[] {
  const selfPid = opts?.selfPid ?? process.pid;
  const selfPpid = opts?.selfPpid ?? process.ppid;
  const seen = new Set<number>();
  const candidates: Array<{ pid: number; ppid: number }> = [];

  for (const rawLine of psOutput.split(/\r?\n/)) {
    let pid = 0;
    let ppid = 0;
    let cmdLine = "";

    const m3 = rawLine.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
    if (m3) {
      pid = Number(m3[1]);
      ppid = Number(m3[2]);
      cmdLine = m3[3]!.trim();
    } else {
      const m2 = rawLine.match(/^\s*(\d+)\s+(.+)$/);
      if (!m2) continue;
      pid = Number(m2[1]);
      ppid = 0;
      cmdLine = m2[2]!.trim();
    }

    if (!Number.isInteger(pid) || pid <= 0 || pid === selfPid || pid === selfPpid) continue;
    if (isExcludedCommandLine(cmdLine)) continue;

    const exe = extractExecutableFromCmdLine(cmdLine, opts?.binPath);
    if (matchesDesktopExecutable(exe, flavor, opts?.binPath) && !seen.has(pid)) {
      seen.add(pid);
      candidates.push({ pid, ppid: Number.isInteger(ppid) && ppid > 0 ? ppid : 0 });
    }
  }
  return filterRootCandidatePids(candidates);
}

export function findRunningDesktopMainPids(
  flavor: DesktopBinaryFlavor,
  binPath?: string,
  platform: NodeJS.Platform = process.platform,
): number[] {
  if (platform === "win32") {
    const exeName = flavor === "antigravity-ide" ? "Antigravity IDE.exe" : "Antigravity.exe";
    const psCmd =
      `Get-CimInstance Win32_Process -Filter "Name='${exeName}'" | ` +
      `Where-Object { $_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch '--ms-enable-electron-run-as-node' -and $_.CommandLine -notmatch 'ELECTRON_RUN_AS_NODE' -and $_.CommandLine -notmatch '[\\\\/]resources[\\\\/]app[\\\\/]out[\\\\/]cli\\.js' -and $_.CommandLine -notmatch 'agy-seat-runtime' -and $_.CommandLine -notmatch ' seat start ' } | ` +
      `Select-Object ProcessId, ParentProcessId, CommandLine | ` +
      `ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }`;
    try {
      const out = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", psCmd],
        { encoding: "utf8", timeout: PS_CMD_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] },
      );
      const candidates: Array<{ pid: number; ppid: number }> = [];
      const seen = new Set<number>();
      for (const line of out.split(/\r?\n/)) {
        const m = line.match(/^\s*(\d+)\s+(\d+)\s*$/);
        if (!m) continue;
        const pid = Number(m[1]);
        const ppid = Number(m[2]);
        if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && pid !== process.ppid && !seen.has(pid)) {
          seen.add(pid);
          candidates.push({ pid, ppid: Number.isInteger(ppid) && ppid > 0 ? ppid : 0 });
        }
      }
      return filterRootCandidatePids(candidates);
    } catch {
      return [];
    }
  }

  try {
    const out = execFileSync("ps", ["-axo", "pid=,ppid=,args="], {
      encoding: "utf8",
      timeout: PS_CMD_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parsePosixDesktopMainPids(out, flavor, { binPath });
  } catch {
    return [];
  }
}

export async function terminateDesktopPidsGracefully(
  pids: number[],
  _flavor: DesktopBinaryFlavor,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const targets = [...new Set(pids)].filter(
    (pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid && pid !== process.ppid && isPidAlive(pid),
  );
  if (targets.length === 0) return;

  for (const pid of targets) {
    if (platform === "win32") {
      try {
        execFileSync("taskkill", ["/PID", String(pid), "/T"], {
          stdio: "ignore",
          timeout: PS_CMD_TIMEOUT_MS,
        });
      } catch {
        // already exited or inaccessible
      }
    } else {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // already exited
      }
    }
  }

  const deadline = Date.now() + GRACEFUL_TERM_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (targets.every((pid) => !isPidAlive(pid))) return;
    await sleepMs(POLL_INTERVAL_MS);
  }

  const survivors = targets.filter((pid) => isPidAlive(pid));
  if (survivors.length === 0) return;

  for (const pid of survivors) {
    if (platform === "win32") {
      try {
        execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          timeout: PS_CMD_TIMEOUT_MS,
        });
      } catch {
        // ignore
      }
    } else {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  }

  const killDeadline = Date.now() + FORCE_KILL_WAIT_MS;
  while (Date.now() < killDeadline) {
    if (survivors.every((pid) => !isPidAlive(pid))) return;
    await sleepMs(POLL_INTERVAL_MS);
  }
}
