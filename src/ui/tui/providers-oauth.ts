import { identify, reset as resetAnalytics, track } from "../../analytics";
import {
  addProvider,
  detectProviders,
  mergeDetectedProviders,
  updateProvider,
} from "../../providers";
import {
  getDefaultBaseUrl,
  getDefaultModel,
  getDefaultSupportedClients,
  PROVIDER_TYPE_NAMES,
  type Provider,
  type ProviderType,
} from "../../providers/types";

export async function persistAddedOrUpdatedProvider(opts: {
  selectedId: string;
  providers: Provider[];
  addType: ProviderType;
  addKey: string;
  addUrl: string;
  addModel: string;
  addCtx: string;
  zh: boolean;
}): Promise<{ mode: "rekeyed" | "added"; toast: string }> {
  const { selectedId, providers, addType, addKey, addUrl, addModel, addCtx, zh } = opts;
  if (selectedId && providers.some((p) => p.id === selectedId)) {
    await updateProvider(selectedId, { apiKey: addKey });
    return { mode: "rekeyed", toast: zh ? "Key 已更新" : "Key updated" };
  }

  const name = PROVIDER_TYPE_NAMES[addType]?.[zh ? "zh" : "en"] || addType;
  const url = addUrl || getDefaultBaseUrl(addType);
  const model = addModel || getDefaultModel(addType);
  const ctxNum = addCtx ? Number.parseInt(addCtx, 10) : Number.NaN;
  const modelContextWindow = Number.isFinite(ctxNum) && ctxNum > 0 ? ctxNum : undefined;

  await addProvider({
    name,
    type: addType,
    apiKey: addKey,
    baseUrl: url,
    model,
    modelContextWindow,
    supportedClients: getDefaultSupportedClients(addType),
  });
  track("provider_added", { provider_type: addType, method: "manual" });
  resetAnalytics();
  identify();
  return { mode: "added", toast: zh ? "已添加" : "Added" };
}

export async function runLocalSubscriptionScan(zh: boolean): Promise<string> {
  const detected = await detectProviders();
  const added = await mergeDetectedProviders(detected);
  if (added > 0) {
    resetAnalytics();
    identify();
  }
  return zh ? `扫描完成，新增 ${added} 个` : `Scan done, ${added} added`;
}

export async function runSubscriptionCliLogin(
  tool: "claude" | "codex",
  providers: Provider[],
  zh: boolean,
): Promise<string> {
  const cmd = tool === "claude" ? ["claude", "auth", "login", "--claudeai"] : ["codex", "login"];
  const proc = Bun.spawn(cmd, { stdin: "inherit", stdout: "pipe", stderr: "pipe" });
  await proc.exited;
  const { invalidateQuotaCache } = await import("../../quota");

  if (tool === "claude") {
    try {
      const chk = Bun.spawn(["claude", "auth", "status"], { stdout: "pipe", stderr: "pipe" });
      const txt = await new Response(chk.stdout).text();
      await chk.exited;
      const st = JSON.parse(txt.trim());
      if (st.loggedIn && st.authMethod === "claude.ai") {
        const email = st.email || "";
        const sub = st.subscriptionType || "pro";
        const nm = `Claude ${sub.charAt(0).toUpperCase() + sub.slice(1)}${email ? ` (${email})` : ""}`;
        const { readClaudeAuth } = await import("../../clients/claude-credentials");
        const snap = await readClaudeAuth();
        const authData =
          snap.credentials || snap.oauthAccount
            ? { credentials: snap.credentials, oauthAccount: snap.oauthAccount }
            : undefined;
        const existing = providers.find((p) => p.type === "claude-subscription" && p.email === email);
        if (!existing) {
          await addProvider({
            name: nm,
            type: "claude-subscription",
            email,
            subscriptionType: sub,
            supportedClients: getDefaultSupportedClients("claude-subscription"),
            authData,
          });
          return zh ? "Claude 订阅已添加" : "Claude subscription added";
        }
        await updateProvider(existing.id, { authData });
        invalidateQuotaCache(existing.id, "claude-subscription");
        return zh ? "已更新 tokens" : "Tokens updated";
      }
      return zh ? "登录失败" : "Login failed";
    } catch {
      return zh ? "检测失败" : "Detection failed";
    }
  }

  try {
    const fs = await import("node:fs/promises");
    const { homedir } = await import("node:os");
    const { join } = await import("node:path");
    const auth = JSON.parse(await fs.readFile(join(homedir(), ".codex", "auth.json"), "utf-8"));
    if (auth.auth_mode === "chatgpt" && auth.tokens?.access_token) {
      let email = "";
      try {
        email = JSON.parse(atob(auth.tokens.id_token.split(".")[1])).email || "";
      } catch {}
      const existing = providers.find((p) => p.type === "codex-subscription" && p.email === email);
      if (!existing) {
        await addProvider({
          name: email ? `Codex Plus (${email})` : "Codex Subscription",
          type: "codex-subscription",
          email: email || undefined,
          supportedClients: getDefaultSupportedClients("codex-subscription"),
          authData: auth,
        });
        return zh ? "Codex 订阅已添加" : "Codex subscription added";
      }
      await updateProvider(existing.id, { authData: auth });
      invalidateQuotaCache(existing.id, "codex-subscription");
      return zh ? "已更新 tokens" : "Tokens updated";
    }
    return zh ? "登录失败" : "Login failed";
  } catch {
    return zh ? "检测失败" : "Detection failed";
  }
}
