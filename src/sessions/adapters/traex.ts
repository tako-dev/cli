import type { ParsedNativeSession } from "../types";
import { parseCodexSessionText } from "./codex";
import { parseClaudeSessionText } from "./claude";

const PARSER_VERSION = 1;

export function parseTraexSessionText(
  text: string,
  sourcePath: string,
): ParsedNativeSession | null {
  const parsed = parseCodexSessionText(text, sourcePath) ?? parseClaudeSessionText(text, sourcePath);
  if (!parsed) return null;
  return {
    parserVersion: PARSER_VERSION,
    messages: parsed.messages,
    session: {
      ...parsed.session,
      key: `traex:${parsed.session.nativeId}`,
      source: "traex",
    },
  };
}
