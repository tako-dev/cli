import { parseAgySessionText } from "./adapters/agy";
import { parseClaudeSessionText } from "./adapters/claude";
import { parseCodexSessionText } from "./adapters/codex";
import { parseDshTakoSessionText } from "./adapters/dsh-tako";
import { parseGeminiSessionText } from "./adapters/gemini";
import { parseGrokSessionText } from "./adapters/grok";
import { parsePiSessionText } from "./adapters/pi";
import { parseTraexSessionText } from "./adapters/traex";
import { parseWorkBuddySessionText } from "./adapters/workbuddy";
import type { NativeSessionSource, ParsedNativeSession } from "./types";

export type SessionTextParser = ((
  text: string,
  sourcePath: string,
  cwd?: string,
  meta?: { title?: string },
) => ParsedNativeSession | null) & { parserVersion: number };

export const SESSION_PARSERS: Record<NativeSessionSource, SessionTextParser> = {
  claude: Object.assign(parseClaudeSessionText, { parserVersion: 2 }),
  codex: Object.assign(parseCodexSessionText, { parserVersion: 2 }),
  gemini: Object.assign(parseGeminiSessionText, { parserVersion: 2 }),
  grok: Object.assign(parseGrokSessionText as unknown as SessionTextParser, { parserVersion: 1 }),
  pi: Object.assign(parsePiSessionText, { parserVersion: 1 }),
  agy: Object.assign(parseAgySessionText, { parserVersion: 1 }),
  workbuddy: Object.assign(parseWorkBuddySessionText, { parserVersion: 1 }),
  "dsh-tako": Object.assign(parseDshTakoSessionText, { parserVersion: 1 }),
  traex: Object.assign(parseTraexSessionText, { parserVersion: 1 }),
};
