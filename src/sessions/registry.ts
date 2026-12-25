import { PARSER_VERSION as AGY_PARSER_VERSION, parseAgySessionText } from "./adapters/agy";
import { PARSER_VERSION as CLAUDE_PARSER_VERSION, parseClaudeSessionText } from "./adapters/claude";
import {
  PARSER_VERSION as CLINE_PARSER_VERSION,
  parseClineSessionText,
  parseRooSessionText,
} from "./adapters/cline";
import { parseCodexSessionText } from "./adapters/codex";
import { PARSER_VERSION as CURSOR_PARSER_VERSION, parseCursorSessionText } from "./adapters/cursor";
import { parseDshTakoSessionText } from "./adapters/dsh-tako";
import { parseGeminiSessionText } from "./adapters/gemini";
import { parseGrokSessionText } from "./adapters/grok";
import { PARSER_VERSION as KIRO_PARSER_VERSION, parseKiroSessionText } from "./adapters/kiro";
import { parsePiSessionText } from "./adapters/pi";
import { PARSER_VERSION as TRAEX_PARSER_VERSION, parseTraexSessionText } from "./adapters/traex";
import { PARSER_VERSION as VSCODE_PARSER_VERSION, parseVscodeSessionText } from "./adapters/vscode";
import { PARSER_VERSION as WINDSURF_PARSER_VERSION, parseWindsurfSessionText } from "./adapters/windsurf";
import { PARSER_VERSION as WORKBUDDY_PARSER_VERSION, parseWorkBuddySessionText } from "./adapters/workbuddy";
import type { NativeSessionSource, ParsedNativeSession } from "./types";

export type SessionTextParser = ((
  text: string,
  sourcePath: string,
  cwd?: string,
  meta?: { title?: string; mtimeMs?: number; nowMs?: number; tailOnly?: boolean; fallbackNativeId?: string },
) => ParsedNativeSession | null) & { parserVersion: number };

export const SESSION_PARSERS: Record<NativeSessionSource, SessionTextParser> = {
  claude: Object.assign(parseClaudeSessionText, { parserVersion: CLAUDE_PARSER_VERSION }),
  codex: Object.assign(parseCodexSessionText, { parserVersion: 2 }),
  gemini: Object.assign(parseGeminiSessionText, { parserVersion: 2 }),
  grok: Object.assign(parseGrokSessionText as unknown as SessionTextParser, { parserVersion: 1 }),
  pi: Object.assign(parsePiSessionText, { parserVersion: 1 }),
  agy: Object.assign(parseAgySessionText, { parserVersion: AGY_PARSER_VERSION }),
  workbuddy: Object.assign(parseWorkBuddySessionText, { parserVersion: WORKBUDDY_PARSER_VERSION }),
  "dsh-tako": Object.assign(parseDshTakoSessionText, { parserVersion: 2 }),
  traex: Object.assign(parseTraexSessionText, { parserVersion: TRAEX_PARSER_VERSION }),
  cursor: Object.assign(parseCursorSessionText, { parserVersion: CURSOR_PARSER_VERSION }),
  vscode: Object.assign(parseVscodeSessionText, { parserVersion: VSCODE_PARSER_VERSION }),
  cline: Object.assign(parseClineSessionText, { parserVersion: CLINE_PARSER_VERSION }),
  roo: Object.assign(parseRooSessionText, { parserVersion: CLINE_PARSER_VERSION }),
  windsurf: Object.assign(parseWindsurfSessionText, { parserVersion: WINDSURF_PARSER_VERSION }),
  kiro: Object.assign(parseKiroSessionText, { parserVersion: KIRO_PARSER_VERSION }),
};
