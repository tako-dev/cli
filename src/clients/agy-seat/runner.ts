import { join } from "node:path";
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { AGY_SKIP_PERMISSIONS_FLAG, findAgyBinary, writeAgySessionSettingsFile } from "../agy";
import { SeatLocalCA } from "./ca";
import { buildSeatChildEnv, startSeatLocalBridge, type BridgeStatusEvent, type SeatLocalBridge } from "./bridge";
import {
  acquireSeat,
  buildDeviceFingerprint,
  releaseSeat,
  switchSeat,
  verifySwitchReceipt,
  type ResolvedSeatCredentials,
} from "./gateway-client";
import {
  acquireSeatLock,
  buildSeatReceipt,
  classifyUpstreamStatus,
  clearSeatReceipt,
  readSeatReceipt,
  validateSessionContinuity,
  writeSeatReceipt,
} from "./session";
import {
  applyCloudInstallationId,
  prepareDesktopAppStorage,
  restorePersonalOrClearPlaceholder,
  writePlaceholderTokens,
} from "./tokens";
import {
  findDesktopAntigravityBinary,
  formatSeatError,
  gatewayClientKind,
  normalizeClientKind,
  normalizeClientOs,
  outputError,
  type ParsedFlags,
} from "./cli-args";

export async function runSeatSession(
  sub: "start" | "bridge",
  flags: ParsedFlags,
  creds: ResolvedSeatCredentials,
): Promise<number> {
  const clientKind = normalizeClientKind(flags.client ?? flags.positional[0]);
  const gwClientKind = gatewayClientKind(clientKind);
  const deviceFp = buildDeviceFingerprint(creds.homeDir);
  let lock: ReturnType<typeof acquireSeatLock> | null = null;

  try {
    lock = acquireSeatLock(creds.homeDir);
    const continuity = validateSessionContinuity({
      homeDir: creds.homeDir,
      stateDir: creds.stateDir,
      gatewayUrl: creds.gatewayUrl,
      takoToken: creds.token,
    });

    const requestedAutoSwitch = !flags.noAutoSwitch;
    const lease = await acquireSeat(creds.gatewayUrl, creds.token, {
      provider: "gemini",
      account_code: flags.account?.trim() || undefined,
      invite_code: flags.invite?.trim() || undefined,
      auto_switch: requestedAutoSwitch,
      force_new_account: Boolean(flags.account?.trim()),
      client_kind: gwClientKind,
      client_os: normalizeClientOs(),
      device_fingerprint: deviceFp,
      lease_token: continuity.proofToken,
      expected_token_hash: continuity.expectedTokenHash,
    });

    const autoSwitchEnabled = requestedAutoSwitch && lease.auto_switch !== false;
    let currentAccount = lease.account_code;
    let lastAlertKey = "";
    let lastAlertAt = 0;
    let switchInFlight: Promise<void> | null = null;

    const emitBridgeJson = (payload: Record<string, unknown>) => {
      if (sub === "bridge" && flags.json) {
        console.log(JSON.stringify(payload));
      }
    };

    const syncReceiptAccount = (accountCode: string) => {
      try {
        const cur = readSeatReceipt(creds.homeDir);
        if (cur) writeSeatReceipt(creds.homeDir, { ...cur, account_code: accountCode });
      } catch {
        // best-effort receipt sync
      }
    };

    const handleBridgeStatus = (ev: BridgeStatusEvent) => {
      const now = Date.now();
      const hdrAccount = (ev.headers["x-tako-seat-account"] ?? "").trim();
      const hdrSwitched = (ev.headers["x-tako-seat-switched"] ?? "").trim().toLowerCase() === "true";

      if (ev.statusCode >= 200 && ev.statusCode < 300) {
        if (hdrAccount && hdrAccount.toLowerCase() !== currentAccount.toLowerCase()) {
          const prevAcc = currentAccount;
          currentAccount = hdrAccount;
          syncReceiptAccount(hdrAccount);
          if (hdrSwitched) {
            if (sub === "bridge" && flags.json) {
              emitBridgeJson({
                event: "seat_switched",
                source: "gateway",
                switched: true,
                lease_id: lease.lease_id,
                from_account_code: prevAcc,
                to_account_code: hdrAccount,
                http_status: ev.statusCode,
                host: ev.host,
                path: ev.path,
                at: new Date(now).toISOString(),
              });
            } else {
              console.error(`\n✓ [Tako 云端席位] 网关已将当前席位自动迁移至 ${hdrAccount}，客户端无需重启。\n`);
            }
          }
        }
        return;
      }

      if (hdrAccount && hdrAccount.toLowerCase() !== currentAccount.toLowerCase()) {
        currentAccount = hdrAccount;
        syncReceiptAccount(hdrAccount);
      }

      const { event: evName, canSwitch } = classifyUpstreamStatus(ev);
      if (!evName) return;
      const fromAcc = currentAccount;

      if (canSwitch && autoSwitchEnabled) {
        if (switchInFlight) return;
        switchInFlight = (async () => {
          try {
            const resp = await switchSeat(creds.gatewayUrl, creds.token, {
              provider: "gemini",
              account_code: "auto",
              client_kind: gwClientKind,
              device_fingerprint: deviceFp,
              lease_token: lease.lease_token,
              from_account_code: fromAcc,
            });
            const verified = verifySwitchReceipt(resp, {
              provider: "gemini",
              expectedLeaseId: lease.lease_id,
              fromAccountCode: fromAcc,
              requireActualSwitch: true,
            });
            currentAccount = verified.accountCode;
            lastAlertKey = "";
            syncReceiptAccount(verified.accountCode);
            if (verified.switched || verified.alreadySwitched) {
              if (sub === "bridge" && flags.json) {
                emitBridgeJson({
                  event: "seat_switched",
                  source: verified.alreadySwitched ? "gateway" : "client",
                  switched: verified.switched,
                  already_switched: verified.alreadySwitched,
                  lease_id: lease.lease_id,
                  from_account_code: fromAcc,
                  to_account_code: verified.accountCode,
                  http_status: ev.statusCode,
                  host: ev.host,
                  path: ev.path,
                  at: new Date(now).toISOString(),
                });
              } else {
                console.error(
                  `\n✓ [Tako 云端席位] 当前席位额度不足，已自动零重启切换至 ${verified.accountCode}。\n`,
                );
              }
            }
          } catch (swErr) {
            if (sub === "bridge" && flags.json) {
              emitBridgeJson({
                event: "quota_exhausted",
                switched: false,
                http_status: ev.statusCode,
                host: ev.host,
                path: ev.path,
                error: formatSeatError(swErr),
                at: new Date(now).toISOString(),
              });
            } else {
              console.error(
                `\n⚠ [Tako 云端席位] 当前席位额度不足且自动换席未成功（${formatSeatError(swErr)}），请稍后重试。\n`,
              );
            }
          }
        })().finally(() => {
          switchInFlight = null;
        });
        return;
      }

      const alertKey = `${evName}:${ev.statusCode}:${fromAcc}`;
      const throttleMs = sub === "bridge" ? 5000 : 10_000;
      if (alertKey === lastAlertKey && now - lastAlertAt < throttleMs) return;
      lastAlertKey = alertKey;
      lastAlertAt = now;

      if (sub === "bridge" && flags.json) {
        emitBridgeJson({
          event: evName,
          switched: false,
          http_status: ev.statusCode,
          host: ev.host,
          path: ev.path,
          at: new Date(now).toISOString(),
        });
        return;
      }

      switch (evName) {
        case "reauth_required":
          console.error("\n⚠ [Tako 云端席位] 席位租约已过期或被回收（401），请重新执行 `tako agy seat` 获取席位。\n");
          break;
        case "access_denied":
          console.error("\n⚠ [Tako 云端席位] 坐席白名单权限已撤销（403 SEAT_ACCESS_DENIED）。\n");
          break;
        case "cloud_isolated":
          console.error("\n⚠ [Tako 云端席位] 该接口已由云端坐席隔离策略拦截（403）。\n");
          break;
        case "subscription_required":
          console.error(
            "\n⚠ [Tako 云端席位] 坐席订阅或 Tako 余额不足已被实时熔断（403），请前往 https://tako.shiroha.tech 核对。\n",
          );
          break;
        case "rate_limited":
          console.error("\n⚠ [Tako 云端席位] 当前请求触发网关保护性限流（429），请稍后重试。\n");
          break;
        case "quota_exhausted":
          console.error("\n⚠ [Tako 云端席位] 当前席位额度不足且暂无可换备车，请稍后重试或手动执行 `tako agy seat switch`。\n");
          break;
      }
    };

    let injected = false;
    let tokResult: ReturnType<typeof writePlaceholderTokens>;
    let ca: SeatLocalCA;
    let bridge: SeatLocalBridge | null = null;

    try {
      writeSeatReceipt(
        creds.homeDir,
        buildSeatReceipt({
          stateDir: creds.stateDir,
          gatewayUrl: creds.gatewayUrl,
          leaseToken: lease.lease_token,
          takoToken: creds.token,
          clientKind: gwClientKind,
          deviceFingerprint: deviceFp,
          leaseId: lease.lease_id,
          accountCode: lease.account_code,
        }),
      );
      tokResult = writePlaceholderTokens(
        creds.homeDir,
        creds.stateDir,
        lease.lease_token,
        lease.account_email,
      );
      injected = true;
      applyCloudInstallationId(creds.homeDir, creds.stateDir, lease.installation_id);
      if (clientKind === "hub" || clientKind === "ide") {
        prepareDesktopAppStorage(creds.homeDir, creds.stateDir, lease.account_email, true);
      }
      ca = SeatLocalCA.loadOrCreate(join(creds.stateDir, "ca"));
      bridge = await startSeatLocalBridge({
        gatewayUrl: creds.gatewayUrl,
        leaseToken: lease.lease_token,
        ca,
        onStatus: handleBridgeStatus,
      });
    } catch (setupErr) {
      if (bridge) {
        await bridge.close().catch(() => {});
      }
      let released = false;
      try {
        const rel = await releaseSeat(creds.gatewayUrl, creds.token, {
          leaseToken: lease.lease_token,
          provider: "gemini",
        });
        released = Boolean(rel.ok && rel.released);
      } catch {
        released = false;
      }
      if (injected) {
        try {
          restorePersonalOrClearPlaceholder(creds.homeDir, creds.stateDir);
        } catch {
          // best-effort rollback
        }
      }
      if (released) {
        try {
          clearSeatReceipt(creds.homeDir);
        } catch {
          // ignore
        }
      }
      throw setupErr;
    }

    const activeBridge = bridge;
    const { env: childEnv, setEnv, unsetEnv } = buildSeatChildEnv(
      process.env,
      activeBridge.proxyUrl,
      ca.certPath,
      ca.bundlePath,
    );

    let cleanedUp = false;
    const cleanup = async (forceReleaseAndRestore = false) => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (switchInFlight) {
        await Promise.race([switchInFlight, new Promise((r) => setTimeout(r, 2000))]).catch(() => {});
      }
      await activeBridge.close().catch(() => {});
      let releaseSucceeded = false;
      if (flags.releaseOnExit || forceReleaseAndRestore) {
        try {
          const rel = await releaseSeat(creds.gatewayUrl, creds.token, {
            leaseToken: lease.lease_token,
            provider: "gemini",
          });
          if (rel.ok && rel.released) {
            releaseSucceeded = true;
          } else {
            console.error(
              "⚠ [Tako 云端席位] 退出时网关未确认归还成功，已保留本终端回执，请稍后执行 `tako agy seat release` 重试。",
            );
          }
        } catch (relErr) {
          console.error(
            `⚠ [Tako 云端席位] 退出时自动归还席位失败（${formatSeatError(relErr)}），已保留本终端回执，请稍后执行 \`tako agy seat release\` 重试。`,
          );
        }
      }
      if (flags.restoreOnExit || forceReleaseAndRestore) {
        try {
          restorePersonalOrClearPlaceholder(creds.homeDir, creds.stateDir);
        } catch (restoreErr) {
          console.error(
            `⚠ [Tako 云端席位] 退出时恢复个人登录态失败（${formatSeatError(restoreErr)}），请手动执行 \`tako agy seat restore-personal\`。`,
          );
        }
      }
      if (releaseSucceeded) {
        try {
          clearSeatReceipt(creds.homeDir);
        } catch {
          // ignore
        }
      }
    };

    if (sub === "bridge") {
      const readyPayload = {
        event: "ready",
        provider: lease.provider ?? "gemini",
        token_source: creds.tokenSource,
        gateway_url: creds.gatewayUrl,
        proxy_url: activeBridge.proxyUrl,
        ca_cert_path: ca.certPath,
        ca_bundle_path: ca.bundlePath,
        lease_id: lease.lease_id,
        account_code: lease.account_code,
        account_email: lease.account_email,
        slot_no: lease.slot_no,
        max_seats: lease.max_seats,
        auto_switch: autoSwitchEnabled,
        billing_covered: lease.billing_covered ?? false,
        expires_at: lease.expires_at,
        remain_quota: lease.remain_quota,
        remain_cny: lease.remain_cny,
        reused_existing: lease.reused_existing,
        personal_backed_up: tokResult.personalBackedUp,
        env: setEnv,
        unset_env: unsetEnv,
      };
      if (flags.json) {
        console.log(JSON.stringify(readyPayload));
      } else {
        console.log(
          `[tako agy seat bridge] ready proxy=${activeBridge.proxyUrl} account=${lease.account_code} slot=#${lease.slot_no} auto_switch=${autoSwitchEnabled} remain=¥${lease.remain_cny.toFixed(4)}`,
        );
      }

      await new Promise<void>((resolveWait) => {
        const done = () => {
          process.off("SIGINT", done);
          process.off("SIGTERM", done);
          resolveWait();
        };
        process.once("SIGINT", done);
        process.once("SIGTERM", done);
        process.stdin.resume();
        process.stdin.once("end", done);
        process.stdin.once("close", done);
      });

      await cleanup();
      return 0;
    }

    // `start` mode: launch local agy CLI or Antigravity Desktop binary with Seat Bridge env
    let binPath = flags.binPath?.trim() || null;
    const childArgs: string[] = [];
    let ephemeralSettingsPath: string | null = null;
    if (clientKind === "cli") {
      binPath = binPath || (await findAgyBinary());
      if (!binPath) {
        await cleanup(true);
        console.error("✗ 未找到本机 `agy` 可执行文件，请先运行 `tako install agy` 或通过 `--bin` 指定路径。");
        return 1;
      }
      const hasSkip = flags.extraArgs.includes(AGY_SKIP_PERMISSIONS_FLAG);
      const hasSettings = flags.extraArgs.some((a) => a === "--settings" || a.startsWith("--settings="));
      if (hasSkip && !hasSettings) {
        try {
          ephemeralSettingsPath = await writeAgySessionSettingsFile(process.cwd());
          childArgs.push("--settings", ephemeralSettingsPath);
        } catch {
          // best effort: skip permissions flag still forwarded
        }
      }
      childArgs.push(...flags.extraArgs);
    } else {
      binPath = binPath || findDesktopAntigravityBinary(creds.homeDir);
      if (!binPath) {
        await cleanup(true);
        console.error("✗ 未找到本机 Antigravity 桌面端应用，请先通过 Tako Switch 安装或通过 `--bin` 指定路径。");
        return 1;
      }
      if (clientKind === "hub") {
        childArgs.push("--subclient_type", "hub");
      }
      childArgs.push(...flags.extraArgs);
    }

    if (clientKind === "cli") {
      console.log(
        `\n☁ [当前模式：云端坐席 CLI] 账号：${lease.account_code} · 自动换高额度=${autoSwitchEnabled ? "开" : "关"}${tokResult.personalBackedUp ? " · 退出后自动还原个人号" : ""}\n`,
      );
    } else {
      console.log(
        `✓ 云端席位就绪：${lease.account_code} (${lease.account_email}) · 槽位 #${lease.slot_no}${lease.max_seats ? `/${lease.max_seats}` : ""} · 自动换席=${autoSwitchEnabled ? "开" : "关"} · 余额 ¥${lease.remain_cny.toFixed(2)}${tokResult.personalBackedUp ? " · 原个人账号已备份" : ""}`,
      );
    }

    const exitCode = await new Promise<number>((resolveExit) => {
      const child = spawn(binPath!, childArgs, {
        env: childEnv,
        stdio: "inherit",
      });
      const forwardSig = (sig: NodeJS.Signals) => {
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
      };
      const onSigInt = () => forwardSig("SIGINT");
      const onSigTerm = () => forwardSig("SIGTERM");
      process.on("SIGINT", onSigInt);
      process.on("SIGTERM", onSigTerm);

      child.on("error", (err) => {
        process.off("SIGINT", onSigInt);
        process.off("SIGTERM", onSigTerm);
        console.error(`✗ 启动客户端失败: ${err.message}`);
        resolveExit(1);
      });
      child.on("exit", (code, signal) => {
        process.off("SIGINT", onSigInt);
        process.off("SIGTERM", onSigTerm);
        resolveExit(code ?? (signal ? 1 : 0));
      });
    });

    if (ephemeralSettingsPath) {
      try { rmSync(ephemeralSettingsPath, { force: true }); } catch { /* ignore */ }
    }
    await cleanup();
    return exitCode;
  } catch (err) {
    return outputError(flags.json, err);
  } finally {
    lock?.release();
  }
}
