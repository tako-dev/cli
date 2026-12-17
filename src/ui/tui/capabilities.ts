import os from "node:os";
import { asciiGlyphs, colorDepthOf, defaultGlyphs, type Border, type ColorDepth, type Glyphs } from "tui";
import { releaseStdinForExternalChild, resetTerminalModes } from "../../terminal-control";

export type GlyphMode = "unicode" | "ascii";

export interface TerminalCapabilities {
  colors: ColorDepth;
  glyphMode: GlyphMode;
  glyphs: Glyphs;
  boxBorder: Border;
  activeBoxBorder: Border;
  isTruecolor: boolean;
}

const TRUECOLOR_PROGRAMS = new Set([
  "vscode",
  "wezterm",
  "ghostty",
  "iterm.app",
  "hyper",
  "alacritty",
  "kitty",
  "warpterminal",
  "tabby",
  "rio",
]);

/**
 * Parses Windows kernel release string (`10.0.22631`) and checks whether build >= 14931
 * (Windows 10 Creators Update+ / Windows 11, where ConPTY & VT truecolor 24-bit SGR are natively supported).
 */
export function isWindowsTruecolorCapableRelease(osRelease: string): boolean {
  const parts = osRelease.trim().split(".");
  const major = Number.parseInt(parts[0] ?? "0", 10);
  const build = Number.parseInt(parts[2] ?? "0", 10);
  if (!Number.isFinite(major)) return false;
  if (major > 10) return true;
  if (major === 10 && Number.isFinite(build) && build >= 14931) return true;
  return false;
}

/**
 * Resolves terminal color depth with explicit Windows Terminal / ConPTY / Win11 awareness.
 * `tui`'s default `colorDepthOf(process.env)` falls back to 16 colors on Windows because
 * PowerShell / cmd / Windows Terminal do not set `COLORTERM=truecolor` by default.
 */
export function resolveTerminalColorDepth(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  osRelease: string = safeOsRelease(),
): ColorDepth {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") {
    return "none";
  }

  const forced = env.TAKO_COLOR_DEPTH?.trim().toLowerCase();
  if (forced === "truecolor" || forced === "256" || forced === "16" || forced === "none") {
    return forced;
  }

  if (env.TERM === "dumb") {
    return "none";
  }

  const colorterm = (env.COLORTERM ?? "").toLowerCase();
  if (colorterm === "truecolor" || colorterm === "24bit") {
    return "truecolor";
  }

  // Windows Terminal, VS Code integrated terminal, modern GPU terminals, or ConEmu ANSI
  if (env.WT_SESSION || env.WT_PROFILE_ID || env.ConEmuANSI === "ON") {
    return "truecolor";
  }

  const termProgram = (env.TERM_PROGRAM ?? "").toLowerCase();
  if (TRUECOLOR_PROGRAMS.has(termProgram)) {
    return "truecolor";
  }
  if (termProgram === "apple_terminal") {
    return "256";
  }

  if (platform === "win32") {
    if (isWindowsTruecolorCapableRelease(osRelease)) {
      return "truecolor";
    }
    return env.ANSICON ? "256" : "16";
  }

  return colorDepthOf(env);
}

export function resolveGlyphMode(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  osRelease: string = safeOsRelease(),
): GlyphMode {
  if (env.TAKO_ASCII === "1" || env.TAKO_ASCII === "true" || env.TERM === "dumb") {
    return "ascii";
  }
  if (
    platform === "win32" &&
    !env.WT_SESSION &&
    !env.TERM_PROGRAM &&
    !isWindowsTruecolorCapableRelease(osRelease)
  ) {
    return "ascii";
  }
  return "unicode";
}

export function detectTerminalCapabilities(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  osRelease: string = safeOsRelease(),
): TerminalCapabilities {
  const colors = resolveTerminalColorDepth(env, platform, osRelease);
  const glyphMode = resolveGlyphMode(env, platform, osRelease);
  const isAscii = glyphMode === "ascii";
  return {
    colors,
    glyphMode,
    glyphs: isAscii ? asciiGlyphs : defaultGlyphs,
    boxBorder: isAscii ? "ascii" : "rounded",
    activeBoxBorder: isAscii ? "ascii" : "heavy",
    isTruecolor: colors === "truecolor",
  };
}

/**
 * Guaranteed post-TUI cleanup before handing control to an external CLI child or exiting.
 * Removes `data` / `resize` listeners that `tui`'s `bindTerminal` attaches to `process.stdin` / `process.stdout`,
 * resets mouse & bracketed-paste modes, leaves raw mode, pauses and unrefs stdin.
 */
export function restoreTerminalAfterTui(
  stdin: NodeJS.ReadStream = process.stdin,
  stdout: NodeJS.WriteStream = process.stdout,
): void {
  try {
    resetTerminalModes(stdout);
  } catch {
    // ignore
  }
  try {
    stdout.removeAllListeners?.("resize");
  } catch {
    // ignore
  }
  try {
    releaseStdinForExternalChild(stdin);
    stdin.unref?.();
  } catch {
    // ignore
  }
}

function safeOsRelease(): string {
  try {
    return os.release();
  } catch {
    return "";
  }
}
