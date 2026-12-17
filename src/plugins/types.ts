export type TakoPluginId = "tako-core" | "tako-mesh";

export type PluginTargetClientId =
  | "agy"
  | "antigravity"
  | "claude-code"
  | "claude-desktop"
  | "workbuddy"
  | "codex"
  | "traex"
  | "grok"
  | "pi"
  | "dsh-tako";

export const ALL_PLUGIN_TARGET_CLIENTS: PluginTargetClientId[] = [
  "agy",
  "antigravity",
  "claude-code",
  "claude-desktop",
  "workbuddy",
  "codex",
  "traex",
  "grok",
  "pi",
  "dsh-tako",
];

export interface TakoPluginDefinition {
  id: TakoPluginId;
  name: string;
  description: string;
  mcpServerKey: string;
  mcpSubcommandArgs: string[];
  skill?: {
    name: string;
    filename: string;
    content: string;
  };
  injectLifecycleHooks?: boolean;
}

export interface PluginSyncOptions {
  home?: string;
  takoHome?: string;
  platform?: NodeJS.Platform;
  clients?: PluginTargetClientId[];
  plugins?: TakoPluginId[];
  createIfClientMissing?: boolean;
}

export interface ClientPluginSyncReport {
  client: PluginTargetClientId;
  detected: boolean;
  changed: boolean;
  actions: string[];
  errors?: string[];
}
