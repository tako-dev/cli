import { formatSeatAccountDisplay } from "./access";
import { buildSeatChildEnv } from "./bridge";
import { attachNamedSignalHandlers, SeatBridgeEngine } from "./bridge-engine";
import {
  formatSeatError,
  gatewayClientKind,
  normalizeClientKind,
  outputError,
  type ParsedFlags,
} from "./cli-args";
import { SEAT_WEB_ORIGIN } from "./constants";
import { desktopSeatHook } from "./desktop";
import { canonicalizeSeatPath, sha256Hex } from "./fs-util";
import {
  acquireSeat,
  buildDeviceFingerprint,
  type ResolvedSeatCredentials,
} from "./gateway-client";
import { computeSeatOwnerHash } from "./ownership";
import { normalizeClientOs } from "./platform";
import {
  acquireSeatLock,
  validateSessionContinuity,
} from "./session";
import {
  applyLeaseToLocalState,
  finalizeBridgeLocalResources,
  syncSeatReceiptAccount,
} from "./shared-bridge-lease";
import { runStartWithSharedBridge, type RunSeatSessionOptions } from "./start-runner";
import { migrateLegacySeatState } from "./state-store";
import { BRIDGE_ALERT_THROTTLE_MS } from "./timeouts";

export type { RunSeatSessionOptions } from "./start-runner";

export async function runSeatSession(
  sub: "start" | "bridge",
  flags: ParsedFlags,
  creds: ResolvedSeatCredentials,
  opts?: RunSeatSessionOptions,
): Promise<number> {
  const clientKind = normalizeClientKind(flags.client ?? flags.positional[0]);
  if (sub === "start") {
    return runStartWithSharedBridge(clientKind, flags, creds, opts);
  }

  const gwClientKind = gatewayClientKind(clientKind);
  const deviceFp = buildDeviceFingerprint(creds.homeDir);
  let lock: ReturnType<typeof acquireSeatLock> | null = null;

  try {
    const canonicalStateDir = canonicalizeSeatPath(creds.stateDir, creds.homeDir);
    migrateLegacySeatState(creds.homeDir, canonicalStateDir);
    lock = acquireSeatLock(creds.homeDir, {
      mode: "bridge",
      owner: computeSeatOwnerHash(canonicalStateDir, creds.homeDir),
      state_dir: canonicalStateDir,
      gateway: sha256Hex(creds.gatewayUrl.replace(/\/+$/, "")),
      identity: creds.token ? sha256Hex(creds.token) : "",
    });
    const continuity = validateSessionContinuity({
      homeDir: creds.homeDir,
      stateDir: canonicalStateDir,
      gatewayUrl: creds.gatewayUrl,
      takoToken: creds.token,
    });
    const backupStateDir = continuity.backupStateDir ?? canonicalStateDir;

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

    let lastAlertKey = "";
    let lastAlertAt = 0;

    const emitBridgeJson = (payload: Record<string, unknown>) => {
      if (flags.json) console.log(JSON.stringify(payload));
    };

    const engine = new SeatBridgeEngine({
      homeDir: creds.homeDir,
      stateDir: canonicalStateDir,
      gatewayUrl: creds.gatewayUrl,
      clientKind: gwClientKind,
      clientOs: normalizeClientOs(),
      deviceFingerprint: deviceFp,
      accountCode: flags.account,
      autoSwitch: requestedAutoSwitch,
      clientAutoSwitch: true,
      readToken: () => creds.token,
      readInvite: () => flags.invite ?? "",
      reacquireMode: "none",
      onAccountChanged: (prevAcc, nextAcc, ev, switchedByGateway) => {
        syncSeatReceiptAccount(creds.homeDir, nextAcc);
        if (!switchedByGateway || ev.statusCode < 200 || ev.statusCode >= 300) return;
        if (flags.json) {
          emitBridgeJson({
            event: "seat_switched",
            source: "gateway",
            switched: true,
            lease_id: lease.lease_id,
            from_account_code: prevAcc,
            to_account_code: nextAcc,
            http_status: ev.statusCode,
            host: ev.host,
            path: ev.path,
            at: new Date().toISOString(),
          });
        } else {
          console.error(
            `\n✓ [Tako 云端席位] 网关已将当前席位自动迁移至 ${formatSeatAccountDisplay(nextAcc)}，客户端无需重启。\n`,
          );
        }
      },
      onAutoSwitchComplete: ({ ok, fromAccount, toAccount, switched, alreadySwitched, ev, error }) => {
        const at = new Date().toISOString();
        if (ok && toAccount) {
          lastAlertKey = "";
          if (switched || alreadySwitched) {
            if (flags.json) {
              emitBridgeJson({
                event: "seat_switched",
                source: alreadySwitched ? "gateway" : "client",
                switched,
                already_switched: alreadySwitched,
                lease_id: lease.lease_id,
                from_account_code: fromAccount,
                to_account_code: toAccount,
                http_status: ev.statusCode,
                host: ev.host,
                path: ev.path,
                at,
              });
            } else {
              console.error(
                `\n✓ [Tako 云端席位] 当前席位额度不足，已自动零重启切换至 ${formatSeatAccountDisplay(toAccount)}。\n`,
              );
            }
          }
          return;
        }
        if (flags.json) {
          emitBridgeJson({
            event: "quota_exhausted",
            switched: false,
            http_status: ev.statusCode,
            host: ev.host,
            path: ev.path,
            error: formatSeatError(error),
            at,
          });
        } else {
          console.error(
            `\n⚠ [Tako 云端席位] 当前席位额度不足且自动换席未成功（${formatSeatError(error)}），请稍后重试。\n`,
          );
        }
      },
      onUpstreamAlert: (classification, ev) => {
        const now = Date.now();
        const fromAcc = engine.currentLease?.accountCode ?? lease.account_code;
        const alertKey = `${classification.event}:${ev.statusCode}:${fromAcc}`;
        if (alertKey === lastAlertKey && now - lastAlertAt < BRIDGE_ALERT_THROTTLE_MS) return;
        lastAlertKey = alertKey;
        lastAlertAt = now;

        if (flags.json) {
          emitBridgeJson({
            event: classification.event,
            switched: false,
            http_status: ev.statusCode,
            host: ev.host,
            path: ev.path,
            at: new Date(now).toISOString(),
          });
          return;
        }
        switch (classification.event) {
          case "reauth_required":
            console.error("\n⚠ [Tako 云端席位] 席位租约已过期或被回收（401），请重新执行 `tako agy seat` 获取席位。\n");
            break;
          case "access_denied":
            console.error("\n⚠ [Tako 云端席位] 云端坐席访问权限已撤销（403 SEAT_ACCESS_DENIED）。\n");
            break;
          case "cloud_isolated":
            console.error("\n⚠ [Tako 云端席位] 该接口已由云端坐席隔离策略拦截（403）。\n");
            break;
          case "subscription_required":
            console.error(
              `\n⚠ [Tako 云端席位] 坐席订阅或 Tako 余额不足已被实时熔断（403），请前往 ${SEAT_WEB_ORIGIN} 核对。\n`,
            );
            break;
          case "rate_limited":
            console.error("\n⚠ [Tako 云端席位] 当前请求触发网关保护性限流（429），请稍后重试。\n");
            break;
          case "quota_exhausted":
            console.error("\n⚠ [Tako 云端席位] 当前席位额度不足且暂无可切换备用节点，请稍后重试或手动执行 `tako agy seat switch`。\n");
            break;
        }
      },
    });

    let injected = false;
    let tokResult: ReturnType<typeof applyLeaseToLocalState>;
    try {
      tokResult = applyLeaseToLocalState({
        homeDir: creds.homeDir,
        backupStateDir,
        gatewayUrl: creds.gatewayUrl,
        takoToken: creds.token,
        clientKind: gwClientKind,
        deviceFingerprint: deviceFp,
        lease,
        prepareDesktop: desktopSeatHook.isDesktopClient(clientKind),
        desktopHook: desktopSeatHook,
      });
      injected = true;
      engine.applyAcquireResponse(lease);
      await engine.startBridge();
    } catch (setupErr) {
      await engine.shutdown().catch(() => {});
      await finalizeBridgeLocalResources({
        homeDir: creds.homeDir,
        backupStateDir,
        gatewayUrl: creds.gatewayUrl,
        takoToken: creds.token,
        leaseToken: lease.lease_token,
        leaseTokenHash: sha256Hex(lease.lease_token),
        shouldRelease: true,
        shouldRestore: injected,
        clearInvalidReceipt: false,
        desktopHook: desktopSeatHook,
      });
      throw setupErr;
    }

    const { setEnv, unsetEnv } = buildSeatChildEnv(
      process.env,
      engine.proxyUrl,
      engine.ca.certPath,
      engine.ca.bundlePath,
      creds.gatewayUrl,
    );
    const autoSwitchEnabled = engine.currentLease?.autoSwitchEnabled ?? false;

    const readyPayload = {
      event: "ready",
      provider: lease.provider ?? "gemini",
      token_source: creds.tokenSource,
      gateway_url: creds.gatewayUrl,
      proxy_url: engine.proxyUrl,
      ca_cert_path: engine.ca.certPath,
      ca_bundle_path: engine.ca.bundlePath,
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
        `[tako agy seat bridge] ready proxy=${engine.proxyUrl} node=${formatSeatAccountDisplay(lease.account_code)} slot=#${lease.slot_no} auto_switch=${autoSwitchEnabled} remain=¥${lease.remain_cny.toFixed(4)}`,
      );
    }

    await new Promise<void>((resolveWait) => {
      const detachSignals = attachNamedSignalHandlers(() => done(), { once: true });
      const done = () => {
        detachSignals();
        process.stdin.off("end", done);
        process.stdin.off("close", done);
        resolveWait();
      };
      process.stdin.resume();
      process.stdin.once("end", done);
      process.stdin.once("close", done);
    });

    await engine.shutdown(async () => {
      const outcome = await finalizeBridgeLocalResources({
        homeDir: creds.homeDir,
        backupStateDir,
        gatewayUrl: creds.gatewayUrl,
        takoToken: creds.token,
        leaseToken: lease.lease_token,
        leaseTokenHash: sha256Hex(lease.lease_token),
        shouldRelease: flags.releaseOnExit,
        shouldRestore: flags.restoreOnExit,
        clearInvalidReceipt: false,
        desktopHook: desktopSeatHook,
      });
      if (flags.releaseOnExit && !outcome.releaseSucceeded) {
        if (outcome.releaseError) {
          console.error(
            `⚠ [Tako 云端席位] 退出时自动归还席位失败（${formatSeatError(outcome.releaseError)}），已保留本终端回执，请稍后执行 \`tako agy seat release\` 重试。`,
          );
        } else {
          console.error(
            "⚠ [Tako 云端席位] 退出时网关未确认归还成功，已保留本终端回执，请稍后执行 `tako agy seat release` 重试。",
          );
        }
      }
      if (flags.restoreOnExit && outcome.restoreError) {
        console.error(
          `⚠ [Tako 云端席位] 退出时恢复个人登录态失败（${formatSeatError(outcome.restoreError)}），请手动执行 \`tako agy seat restore-personal\`。`,
        );
      }
    });
    return 0;
  } catch (err) {
    return outputError(flags.json, err);
  } finally {
    lock?.release();
  }
}
