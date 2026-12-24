import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { createHash } from "crypto";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  computeUserIdHash,
  getOrCreateDeviceId,
  isTelemetrySuppressed,
  normalizeTelemetryArch,
  normalizeTelemetryOS,
  resetClientForTest,
  sanitizeTelemetryProps,
  scrubTelemetryText,
  setTelemetryTransportForTest,
  shutdown,
  trackEvent,
  reportError,
} from "../src/analytics/client";
import {
  reportCliUpdateFailure,
  reset as resetAnalytics,
  track,
} from "../src/analytics";

describe("Tako CLI -> Tako Telemetry migration", () => {
  let tmpHome = "";
  let prevTakoHome: string | undefined;

  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), "tako-cli-tel-"));
    prevTakoHome = process.env.TAKO_HOME;
    process.env.TAKO_HOME = tmpHome;
    resetClientForTest();
    resetAnalytics();
    setTelemetryTransportForTest(null);
  });

  afterEach(() => {
    setTelemetryTransportForTest(null);
    resetClientForTest();
    resetAnalytics();
    if (prevTakoHome === undefined) delete process.env.TAKO_HOME;
    else process.env.TAKO_HOME = prevTakoHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it("computes user_id_hash byte-for-byte identical to Tako Switch Desktop", () => {
    const apiId = "100042";
    const expected = createHash("sha256")
      .update(`tako-uid:${apiId}`)
      .digest("hex")
      .slice(0, 16);
    expect(computeUserIdHash(apiId)).toBe(expected);
    expect(computeUserIdHash(apiId)).toHaveLength(16);
    expect(computeUserIdHash("")).toBe("");
    expect(computeUserIdHash(undefined)).toBe("");
  });

  it("suppresses telemetry by default during unit tests and dev builds", () => {
    expect(isTelemetrySuppressed()).toBe(true);
  });

  it("persists a dedicated cli-* device_id under TAKO_HOME/cli-device-id", () => {
    const first = getOrCreateDeviceId();
    expect(first.startsWith("cli-")).toBe(true);
    const idFile = join(tmpHome, "cli-device-id");
    expect(existsSync(idFile)).toBe(true);
    expect(readFileSync(idFile, "utf8").trim()).toBe(first);

    resetClientForTest();
    const second = getOrCreateDeviceId();
    expect(second).toBe(first);
  });

  it("normalizes OS/Arch and scrubs secrets, JWTs, emails, and user home paths", () => {
    expect(normalizeTelemetryOS("darwin")).toBe("macos");
    expect(normalizeTelemetryOS("win32")).toBe("windows");
    expect(normalizeTelemetryOS("linux")).toBe("linux");
    expect(normalizeTelemetryArch("arm64")).toBe("aarch64");
    expect(normalizeTelemetryArch("x64")).toBe("x86_64");

    const scrubbed = scrubTelemetryText(
      "failed sk-1234567890abcdef for alice@example.com at /Users/alice/.tako/cli",
    );
    expect(scrubbed).not.toContain("sk-1234567890abcdef");
    expect(scrubbed).not.toContain("alice@example.com");
    expect(scrubbed).not.toContain("/Users/alice");
    expect(scrubbed).toContain("/Users/~");

    const props = sanitizeTelemetryProps({
      from_version: "0.3.85",
      email: "alice@example.com",
      api_key: "sk-1234567890abcdef",
      token: "Bearer abc",
      client_id: "antigravity",
    });
    expect(props.from_version).toBe("0.3.85");
    expect(props.client_id).toBe("antigravity");
    expect("email" in props).toBe(false);
    expect("api_key" in props).toBe(false);
    expect("token" in props).toBe(false);
  });

  it("sends unified tako-telemetry /v1/events and /v1/errors envelopes and flushes on shutdown()", async () => {
    const sent: Array<{ url: string; body: any }> = [];
    setTelemetryTransportForTest(async (url, body) => {
      await new Promise((r) => setTimeout(r, 15));
      sent.push({ url, body });
    });

    const userHash = computeUserIdHash("7");
    trackEvent("cli_updated", userHash, { from_version: "0.3.85", to_version: "0.3.86" }, { targetApp: "tako-cli", ok: true });
    reportError({
      source: "updater",
      category: "cli_updater",
      error_type: "CliUpdateLoopBlocked",
      message: "loop 0.3.81 -> 0.3.82 blocked",
    });

    await shutdown(1000);

    expect(sent).toHaveLength(2);
    expect(sent[0].url).toBe("https://telemetry.lven.asia/v1/events");
    expect(sent[0].body.app_name).toBe("tako-cli");
    expect(sent[0].body.user_id_hash).toBe(userHash);
    expect(sent[0].body.events[0].event_name).toBe("cli_updated");
    expect(sent[0].body.events[0].target_app).toBe("tako-cli");
    expect(sent[0].body.events[0].ok).toBe(true);

    expect(sent[1].url).toBe("https://telemetry.lven.asia/v1/errors");
    expect(sent[1].body.app_name).toBe("tako-cli");
    expect(sent[1].body.errors[0].error_type).toBe("CliUpdateLoopBlocked");
  });

  it("reports updater verify failure & loop circuit breaker to both /v1/events and /v1/errors", async () => {
    mkdirSync(tmpHome, { recursive: true });
    writeFileSync(
      join(tmpHome, "config.json"),
      JSON.stringify({ apiId: "7", telemetryEnabled: true }),
      "utf8",
    );
    const sent: Array<{ url: string; body: any }> = [];
    setTelemetryTransportForTest(async (url, body) => {
      sent.push({ url, body });
    });

    track("cli_started");
    reportCliUpdateFailure("verify_failed", {
      fromVersion: "0.3.81",
      toVersion: "0.3.82",
      actualVersion: "0.3.81",
    });
    reportCliUpdateFailure("loop_blocked", {
      fromVersion: "0.3.81",
      toVersion: "0.3.82",
    });

    // Give async loadConfig microtasks a tick before shutdown flush
    await new Promise((r) => setTimeout(r, 40));
    await shutdown(1000);

    const eventNames = sent
      .filter((x) => x.url.endsWith("/v1/events"))
      .map((x) => x.body.events[0].event_name);
    const errorTypes = sent
      .filter((x) => x.url.endsWith("/v1/errors"))
      .map((x) => x.body.errors[0].error_type);

    expect(eventNames).toContain("cli_started");
    expect(eventNames).toContain("cli_update_verify_failed");
    expect(eventNames).toContain("cli_update_loop_blocked");
    expect(errorTypes).toContain("CliUpdateVerifyFailed");
    expect(errorTypes).toContain("CliUpdateLoopBlocked");
  });
});
