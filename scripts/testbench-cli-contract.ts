#!/usr/bin/env bun
/**
 * Upstream CLI <-> Tako Gateway black-box contract probe (0 real Token cost, 0 self-hosted CDN).
 *
 * Always re-execs inside a fresh isolated temporary HOME + TAKO_HOME sandbox so host
 * dotfiles (~/.codex, ~/.claude, ~/.pi, ~/.tako) are NEVER read or modified.
 * Installs the latest upstream npm CLIs (claude-code, codex, pi), wires them through
 * tako-cli's REAL client adapters against an in-process Mock Tako Gateway, and emits
 * TestBench-compatible $LAB_OUT/summary.json + cli-contract-report.json.
 *
 * Usage:
 *   bun scripts/testbench-cli-contract.ts [--clients claude-code,codex,pi,agy] [--skip-install]
 */

import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startMockTakoGateway, type CapturedGatewayRequest } from "./lib/mock-tako-gateway";

export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ContractEvalResult {
  ok: boolean;
  detail: string;
}

export function evaluateClaudeContract(opts: {
  version: string;
  expectedModel: string;
  requests: CapturedGatewayRequest[];
  exitCode: number | null;
  stdout: string;
  stderr: string;
  replyText: string;
}): ContractEvalResult {
  const msgReqs = opts.requests.filter((r) => r.path === "/v1/messages" && r.method === "POST");
  if (msgReqs.length === 0) {
    return {
      ok: false,
      detail: `v${opts.version}: 未观测到任何 POST /v1/messages 请求 (exit=${opts.exitCode}, err=${(opts.stderr || opts.stdout).slice(0, 220)})`,
    };
  }
  const authFailed = msgReqs.filter((r) => !r.authMatched);
  if (authFailed.length > 0) {
    return {
      ok: false,
      detail: `v${opts.version}: 鉴权头未命中预期 API Key (401 count=${authFailed.length}, scheme=${authFailed[0].authScheme})`,
    };
  }
  const leakedModels = msgReqs
    .map((r) => r.model ?? "null")
    .filter((m) => m !== opts.expectedModel);
  if (leakedModels.length > 0) {
    return {
      ok: false,
      detail: `v${opts.version}: 模型钉死泄露！预期 ${opts.expectedModel}，实测收到 [${[...new Set(leakedModels)].join(", ")}]`,
    };
  }
  if (opts.exitCode !== 0) {
    return {
      ok: false,
      detail: `v${opts.version}: 请求到达网关但进程异常退出 exit=${opts.exitCode} (${(opts.stderr || opts.stdout).slice(0, 220)})`,
    };
  }
  if (!opts.stdout.includes(opts.replyText)) {
    return {
      ok: false,
      detail: `v${opts.version}: 进程退出 0 但输出缺少预期回复标记 ${opts.replyText}`,
    };
  }
  return {
    ok: true,
    detail: `v${opts.version}: POST /v1/messages ×${msgReqs.length} 命中（auth=${msgReqs[0].authScheme}, model=${opts.expectedModel} 0泄露, exit=0）`,
  };
}

export function evaluateCodexContract(opts: {
  version: string;
  expectedModel: string;
  requests: CapturedGatewayRequest[];
  configToml: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  replyText: string;
}): ContractEvalResult {
  if (!opts.configToml.includes('model_provider = "tako"')) {
    return { ok: false, detail: `v${opts.version}: config.toml 缺少 model_provider = "tako"` };
  }
  if (opts.configToml.includes("supports_websockets") || opts.configToml.includes("responses_websockets_v2")) {
    return { ok: false, detail: `v${opts.version}: config.toml 残留禁止的 WebSocket 标记` };
  }
  const apiReqs = opts.requests.filter(
    (r) => (r.path === "/v1/responses" || r.path === "/v1/chat/completions") && r.method === "POST",
  );
  if (apiReqs.length === 0) {
    return {
      ok: false,
      detail: `v${opts.version}: 未观测到任何 POST /v1/responses 请求 (exit=${opts.exitCode}, err=${(opts.stderr || opts.stdout).slice(0, 240)})`,
    };
  }
  const authFailed = apiReqs.filter((r) => !r.authMatched);
  if (authFailed.length > 0) {
    return {
      ok: false,
      detail: `v${opts.version}: Codex 鉴权头未命中预期 Bearer Token (401 count=${authFailed.length})`,
    };
  }
  const wrongModels = apiReqs.map((r) => r.model ?? "null").filter((m) => m !== opts.expectedModel);
  if (wrongModels.length > 0) {
    return {
      ok: false,
      detail: `v${opts.version}: Codex 发送模型不匹配（预期 ${opts.expectedModel}，实测 [${[...new Set(wrongModels)].join(", ")}]）`,
    };
  }
  const combined = `${opts.stdout}\n${opts.stderr}`;
  if (opts.exitCode !== 0) {
    return {
      ok: false,
      detail: `v${opts.version}: 请求已命中 ${apiReqs[0].path} 但进程退出 exit=${opts.exitCode} (${combined.slice(-240)})`,
    };
  }
  if (!combined.includes(opts.replyText)) {
    return {
      ok: false,
      detail: `v${opts.version}: 退出码 0 但输出缺少预期回复标记 ${opts.replyText}`,
    };
  }
  return {
    ok: true,
    detail: `v${opts.version}: POST ${apiReqs[0].path} ×${apiReqs.length} 命中（Bearer OK, model=${opts.expectedModel}, 无WS残留, exit=0）`,
  };
}

export function evaluateAgyTierContract(tiers: {
  pro: string;
  flash: string;
  flashLite: string;
}): ContractEvalResult {
  const expensiveRe = /^claude-(opus|sonnet)-/i;
  if (expensiveRe.test(tiers.flash) || expensiveRe.test(tiers.flashLite)) {
    return {
      ok: false,
      detail: `AGY 后台轻量档误选贵价 Claude 模型: flash=${tiers.flash}, flashLite=${tiers.flashLite}`,
    };
  }
  return {
    ok: true,
    detail: `AGY 模型分档护栏通过（pro=${tiers.pro}, flash=${tiers.flash}, flashLite=${tiers.flashLite}，无贵价后台泄露）`,
  };
}

async function runProcessWithTimeout(
  cmd: string[],
  opts: { env: Record<string, string | undefined>; cwd: string; stdinText?: string; timeoutMs: number },
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const proc = Bun.spawn(cmd, {
    env: opts.env,
    cwd: opts.cwd,
    stdin: opts.stdinText !== undefined ? "pipe" : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (opts.stdinText !== undefined && proc.stdin && typeof proc.stdin !== "number") {
    proc.stdin.write(opts.stdinText);
    proc.stdin.end();
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      /* ignore */
    }
  }, opts.timeoutMs);

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  return { exitCode, stdout, stderr, timedOut };
}

function prelinkHostBun(sandboxTako: string): void {
  if (process.env.TAKO_CONTRACT_REUSE_BUN === "0") return;
  try {
    const bunBinDir = join(sandboxTako, "bun", "bin");
    mkdirSync(bunBinDir, { recursive: true });
    const binName = process.platform === "win32" ? "bun.exe" : "bun";
    const target = join(bunBinDir, binName);
    symlinkSync(process.execPath, target);
  } catch {
    // Best-effort speedup; installer will fall back to downloading bun if symlink fails.
  }
}

async function runIsolatedParent(): Promise<void> {
  const sandboxRoot = mkdtempSync(join(tmpdir(), "tako-cli-contract-"));
  const sandboxHome = join(sandboxRoot, "home");
  const sandboxTako = join(sandboxRoot, "tako");
  const sandboxWork = join(sandboxRoot, "work");
  mkdirSync(sandboxHome, { recursive: true });
  mkdirSync(sandboxTako, { recursive: true });
  mkdirSync(sandboxWork, { recursive: true });
  prelinkHostBun(sandboxTako);

  const labOut = resolve(process.env.LAB_OUT || join(process.cwd(), "lab-out"));
  mkdirSync(labOut, { recursive: true });

  try {
    const child = Bun.spawn([process.execPath, import.meta.path, ...process.argv.slice(2)], {
      env: {
        ...process.env,
        HOME: sandboxHome,
        USERPROFILE: sandboxHome,
        TAKO_HOME: sandboxTako,
        XDG_CONFIG_HOME: join(sandboxHome, ".config"),
        LAB_OUT: labOut,
        __TAKO_CONTRACT_ISOLATED: "1",
        __TAKO_CONTRACT_HOME: sandboxHome,
        __TAKO_CONTRACT_WORK: sandboxWork,
      },
      cwd: process.cwd(),
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    const rc = await child.exited;
    process.exit(rc);
  } finally {
    rmSync(sandboxRoot, { recursive: true, force: true });
  }
}

async function runIsolatedChild(): Promise<void> {
  const sandboxHome = process.env.__TAKO_CONTRACT_HOME || "";
  const sandboxWork = process.env.__TAKO_CONTRACT_WORK || "";
  if (!sandboxHome || resolve(homedir()) !== resolve(sandboxHome)) {
    throw new Error(
      `Refusing to run outside isolated HOME sandbox (homedir=${homedir()}, expected=${sandboxHome})`,
    );
  }

  const args = process.argv.slice(2);
  let clientsRaw = "claude-code,codex,pi,agy";
  let skipInstall = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--clients" && args[i + 1]) {
      clientsRaw = args[++i];
    } else if (args[i] === "--skip-install") {
      skipInstall = true;
    }
  }
  const requested = clientsRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const labOut = resolve(process.env.LAB_OUT || join(process.cwd(), "lab-out"));
  mkdirSync(labOut, { recursive: true });

  const MOCK_KEY = "sk-tako-contract-probe-0001";
  const REPLY_TEXT = "TAKO_CONTRACT_OK";
  const gateway = startMockTakoGateway({ apiKey: MOCK_KEY, replyText: REPLY_TEXT });

  const checks: CheckResult[] = [];
  const details: Record<string, any> = {
    startedAt: new Date().toISOString(),
    platform: `${process.platform}-${process.arch}`,
    clients: {},
  };

  try {
    const { installClient, getInstalledClientVersion, ensureBunInstalled, ensureNodeInstalled, getBunPath, getNodePath } = await import("../src/installer");
    const { getClient, getClientEntryPath, getClientBinPath, buildClientLaunchCommand } = await import("../src/clients/base");
    const { claudeCodeClient } = await import("../src/clients/claude-code");
    const { codexClient } = await import("../src/clients/codex");
    const { piClient } = await import("../src/clients/pi");
    const { AGY_CONFLICTING_ENV_KEYS } = await import("../src/clients/agy");
    const { computeAgyGatewayEnvVars, resolveAgyTierModels } = await import("../src/clients/agy-models");

    await ensureBunInstalled();
    const bunPath = await getBunPath();
    const resolveCmd = async (client: any, extraArgs: string[]): Promise<string[]> => {
      const binPath = (await getClientEntryPath(client)) ?? getClientBinPath(client);
      const rawNode = client.runtime === "node" ? await getNodePath() : undefined;
      const nodePath =
        client.runtime === "node"
          ? (rawNode && existsSync(rawNode) ? rawNode : Bun.which("node") ?? "node")
          : undefined;
      return buildClientLaunchCommand(client, binPath, bunPath, extraArgs, process.platform, nodePath);
    };

    // 1. Claude Code upstream contract probe
    if (requested.includes("claude-code")) {
      const t0 = Date.now();
      gateway.reset();
      try {
        if (!skipInstall) {
          console.log("[contract:claude-code] installing latest @anthropic-ai/claude-code ...");
          await installClient(claudeCodeClient);
        }
        const version = (await getInstalledClientVersion(claudeCodeClient)) ?? "unknown";
        const provider = {
          type: "custom" as const,
          apiKey: MOCK_KEY,
          baseUrl: gateway.url,
          model: "mimo-v2.6-pro",
        };
        const baseEnv = claudeCodeClient.getEnvVars(provider);
        const setupRes = await claudeCodeClient.setupConfigFiles?.(provider, undefined, {
          forLaunch: true,
          launchEnvVars: baseEnv,
          workingDir: sandboxWork,
        });
        const launchCmd = await resolveCmd(claudeCodeClient, [
          ...(setupRes?.args ?? []),
          "--print",
          "--output-format",
          "json",
          "--no-session-persistence",
          "--permission-mode",
          "bypassPermissions",
          "Reply TAKO_CONTRACT_OK",
        ]);
        const runEnv: Record<string, string | undefined> = {
          ...process.env,
          ...baseEnv,
          ...(setupRes?.env ?? {}),
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1",
          NO_PROXY: "127.0.0.1,localhost",
          no_proxy: "127.0.0.1,localhost",
        };
        const res = await runProcessWithTimeout(launchCmd, {
          env: runEnv,
          cwd: sandboxWork,
          timeoutMs: 45_000,
        });
        const ev = evaluateClaudeContract({
          version,
          expectedModel: "mimo-v2.6-pro",
          requests: [...gateway.requests],
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          replyText: REPLY_TEXT,
        });
        checks.push({
          name: `claude-code v${version} · 上游网关与模型钉死契约`,
          ok: ev.ok,
          detail: ev.detail,
        });
        details.clients["claude-code"] = {
          version,
          ok: ev.ok,
          durationMs: Date.now() - t0,
          requests: [...gateway.requests],
          exitCode: res.exitCode,
          timedOut: res.timedOut,
        };
      } catch (err: any) {
        checks.push({
          name: "claude-code · 上游网关与模型钉死契约",
          ok: false,
          detail: `执行异常: ${String(err?.message ?? err).slice(0, 300)}`,
        });
      }
    }

    // 2. Codex CLI upstream contract probe
    if (requested.includes("codex")) {
      const t0 = Date.now();
      gateway.reset();
      try {
        if (!skipInstall) {
          console.log("[contract:codex] installing latest @openai/codex ...");
          await installClient(codexClient);
        }
        const version = (await getInstalledClientVersion(codexClient)) ?? "unknown";
        const provider = {
          type: "custom" as const,
          apiKey: MOCK_KEY,
          baseUrl: gateway.url,
          model: "gpt-5.5",
        };
        const setupRes = await codexClient.setupConfigFiles?.(provider, [], {
          forLaunch: true,
          workingDir: sandboxWork,
        });
        const codexCfgPath = join(sandboxHome, ".codex", "config.toml");
        const configToml = readFileSync(codexCfgPath, "utf-8");
        const launchCmd = await resolveCmd(codexClient, [
          "exec",
          "--skip-git-repo-check",
          "--dangerously-bypass-approvals-and-sandbox",
          ...(setupRes?.args ?? []),
          "Reply TAKO_CONTRACT_OK",
        ]);
        const runEnv: Record<string, string | undefined> = {
          ...process.env,
          ...codexClient.getEnvVars(provider),
          ...(setupRes?.env ?? {}),
          NO_PROXY: "127.0.0.1,localhost",
          no_proxy: "127.0.0.1,localhost",
        };
        const res = await runProcessWithTimeout(launchCmd, {
          env: runEnv,
          cwd: sandboxWork,
          timeoutMs: 45_000,
        });
        const ev = evaluateCodexContract({
          version,
          expectedModel: "gpt-5.5",
          requests: [...gateway.requests],
          configToml,
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          replyText: REPLY_TEXT,
        });
        checks.push({
          name: `codex v${version} · 上游 /v1/responses 与 config.toml 契约`,
          ok: ev.ok,
          detail: ev.detail,
        });
        details.clients.codex = {
          version,
          ok: ev.ok,
          durationMs: Date.now() - t0,
          requests: [...gateway.requests],
          exitCode: res.exitCode,
          timedOut: res.timedOut,
        };
      } catch (err: any) {
        checks.push({
          name: "codex · 上游 /v1/responses 与 config.toml 契约",
          ok: false,
          detail: `执行异常: ${String(err?.message ?? err).slice(0, 300)}`,
        });
      }
    }

    // 3. Pi CLI install + settings/env contract probe
    if (requested.includes("pi")) {
      const t0 = Date.now();
      try {
        if (!skipInstall) {
          console.log("[contract:pi] installing latest @mariozechner/pi-coding-agent ...");
          if (!Bun.which("node")) {
            await ensureNodeInstalled();
          }
          await installClient(piClient);
        }
        const version = (await getInstalledClientVersion(piClient)) ?? "unknown";
        const provider = {
          type: "custom" as const,
          apiKey: MOCK_KEY,
          baseUrl: gateway.url,
          model: "gpt-5.5",
        };
        const setupRes = await piClient.setupConfigFiles?.(provider, [], {
          forLaunch: false,
        });
        const envVars = piClient.getEnvVars(provider);
        const launchCmd = await resolveCmd(piClient, ["--version"]);
        const verRes = await runProcessWithTimeout(launchCmd, {
          env: { ...process.env, ...envVars },
          cwd: sandboxWork,
          timeoutMs: 20_000,
        });
        const settingsPath = join(sandboxHome, ".pi", "agent", "settings.json");
        const settingsJson = JSON.parse(readFileSync(settingsPath, "utf-8"));
        const envOk = envVars.TAKO_BASE_URL === gateway.url && envVars.TAKO_API_KEY === MOCK_KEY;
        const cfgOk = settingsJson.defaultProvider === "tako" && settingsJson.defaultModel === "gpt-5.5";
        const argsOk = Boolean(setupRes?.args?.includes("--provider") && setupRes?.args?.includes("tako"));
        const ok = verRes.exitCode === 0 && envOk && cfgOk && argsOk;
        checks.push({
          name: `pi v${version} · 上游安装与 settings.json/env 网关注入契约`,
          ok,
          detail: ok
            ? `v${version}: pi --version exit=0, settings.json defaultProvider=tako/model=gpt-5.5, TAKO_BASE_URL/TAKO_API_KEY 注入完整`
            : `v${version}: exit=${verRes.exitCode}, envOk=${envOk}, cfgOk=${cfgOk}, argsOk=${argsOk}`,
        });
        details.clients.pi = { version, ok, durationMs: Date.now() - t0 };
      } catch (err: any) {
        checks.push({
          name: "pi · 上游安装与 settings.json/env 网关注入契约",
          ok: false,
          detail: `执行异常: ${String(err?.message ?? err).slice(0, 300)}`,
        });
      }
    }

    // 4. Antigravity (agy) model tier & env isolation contract guard
    if (requested.includes("agy")) {
      const t0 = Date.now();
      try {
        const modelsResp = await fetch(`${gateway.url}/v1/models`);
        const catalogJson = (await modelsResp.json()) as { data: Array<{ id: string }> };
        const modelIds = catalogJson.data.map((m) => m.id);
        // Put expensive claude-sonnet/opus first to verify FLASH tier NEVER accidentally selects them (#60 guard)
        const tiers = resolveAgyTierModels([
          "claude-opus-4-6",
          "claude-sonnet-4-6",
          ...modelIds,
        ]);
        const tierEv = evaluateAgyTierContract(tiers);
        const envVars = computeAgyGatewayEnvVars({
          type: "custom",
          apiKey: MOCK_KEY,
          baseUrl: gateway.url,
          model: "gemini-4-pro",
        });
        const conflictCheck = AGY_CONFLICTING_ENV_KEYS.every((k) => !envVars[k]);
        const wireOk = envVars.AGY_LLM_GATEWAY_WIRE_PROTOCOL === "openai";
        const ok = tierEv.ok && conflictCheck && wireOk;
        checks.push({
          name: "agy · 网关分档防误选贵模型与环境变量隔离契约",
          ok,
          detail: ok
            ? `${tierEv.detail}；wire=${envVars.AGY_LLM_GATEWAY_WIRE_PROTOCOL}；冲突 env 键 ${AGY_CONFLICTING_ENV_KEYS.length} 项干净`
            : `${tierEv.detail}；wire=${envVars.AGY_LLM_GATEWAY_WIRE_PROTOCOL}；conflictCheck=${conflictCheck}`,
        });
        details.clients.agy = { ok, tiers, durationMs: Date.now() - t0 };
      } catch (err: any) {
        checks.push({
          name: "agy · 网关分档防误选贵模型与环境变量隔离契约",
          ok: false,
          detail: `执行异常: ${String(err?.message ?? err).slice(0, 300)}`,
        });
      }
    }

    if (!getClient("claude-code") || !getClient("codex")) {
      checks.push({
        name: "tako-cli · 内置客户端注册表完整性",
        ok: false,
        detail: "claude-code 或 codex 未成功注册",
      });
    }
  } finally {
    gateway.stop();
  }

  details.finishedAt = new Date().toISOString();
  details.checks = checks;
  details.passed = checks.length > 0 && checks.every((c) => c.ok);

  writeFileSync(join(labOut, "summary.json"), JSON.stringify(checks, null, 2) + "\n", "utf-8");
  writeFileSync(join(labOut, "cli-contract-report.json"), JSON.stringify(details, null, 2) + "\n", "utf-8");

  for (const c of checks) {
    console.log(`[${c.ok ? "PASS" : "FAIL"}] ${c.name}: ${c.detail}`);
  }
  process.exit(details.passed ? 0 : 1);
}

if (import.meta.main) {
  const runner = process.env.__TAKO_CONTRACT_ISOLATED === "1" ? runIsolatedChild : runIsolatedParent;
  runner().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
