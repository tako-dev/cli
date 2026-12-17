import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "../src/clients";
import type { ClientConfig, LaunchOption } from "../src/clients/base";
import { isClientInstalledFast } from "../src/ui/shared/launcher-data";
import { renderGroupPickerToText, renderProviderPickerToText } from "../src/ui/tui/pickers";
import { createVersionViewTestHarness } from "../src/ui/tui/versions-view";

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe("isClientInstalledFast & UX Polish UI / CLI contracts", () => {
  it("detects system clients via resolveBin without throwing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tako-fast-inst-"));
    tempDirs.push(dir);
    const binPath = join(dir, "mock-agy");
    writeFileSync(binPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const installedClient: ClientConfig = {
      id: "agy",
      name: "Antigravity (agy)",
      package: "system:agy",
      command: "agy",
      install: "system",
      resolveBin: async () => binPath,
      getEnvVars: () => ({}),
    };
    const missingClient: ClientConfig = {
      ...installedClient,
      resolveBin: async () => null,
    };

    expect(await isClientInstalledFast(installedClient)).toBe(true);
    expect(await isClientInstalledFast(missingClient)).toBe(false);
  });

  it("renders GroupPicker model default item 0 and ProviderPicker k/m shortcut hints", () => {
    const modelOptions: LaunchOption[] = [
      {
        id: "model-claude-opus-4-6",
        label: { en: "Claude Opus 4.6", zh: "Claude Opus 4.6" },
        shortLabel: "Opus 4.6",
        description: { en: "Opus", zh: "Opus" },
        flag: "--model claude-opus-4-6",
        args: ["--model", "claude-opus-4-6"],
        group: "model",
      },
    ];

    const out1 = renderGroupPickerToText({
      group: "model",
      options: modelOptions,
      enabled: new Set<string>(),
      pickerIdx: 0,
      zh: true,
      query: "",
    });
    expect(out1).toContain("默认（跟随客户端，不传 --model）");
    expect(out1).toContain("★");

    const out2 = renderGroupPickerToText({
      group: "model",
      options: modelOptions,
      enabled: new Set<string>(),
      pickerIdx: 0,
      zh: false,
      query: "opus",
    });
    expect(out2).not.toContain("Default (client built-in, no --model)");
    expect(out2).toContain("Claude Opus 4.6");

    const out3 = renderProviderPickerToText({
      provs: [
        {
          id: "tako-builtin",
          name: "Tako",
          type: "tako",
          apiKey: "cr_test",
          supportedClients: ["agy"],
          builtin: true,
        },
      ],
      provIdx: 0,
      pickerIdx: 0,
      zh: true,
    });
    expect(out3).toContain("改Key");
    expect(out3).toContain("管理");
  });

  it("renders ClientVersionView focused on initialClientId='agy' with one-click 'latest' entry", async () => {
    const h = createVersionViewTestHarness({
      initialClientId: "agy",
      onDone: () => {},
    });
    try {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && !h.screenText().includes("latest")) {
        await Bun.sleep(40);
      }
      const out = h.screenText();
      expect(out).toContain("latest");
      expect(out).toMatch(/官方最新（安装\/更新）|official latest/);
    } finally {
      h.dispose();
    }
  });

  it("forwards `tako agy --help` directly to agy instead of intercepting with Tako showHelp()", async () => {
    if (process.platform === "win32") return;
    const tmp = mkdtempSync(join(tmpdir(), "tako-subcmd-agy-"));
    tempDirs.push(tmp);
    const takoHome = join(tmp, "tako-home");
    const mockAgy = join(tmp, "mock-agy");
    const argsFile = join(tmp, "agy-args.json");
    writeFileSync(
      mockAgy,
      `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argsFile)}\necho "AGY_NATIVE_HELP"\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(tmp, "setup.json"),
      JSON.stringify({
        apiKey: "cr_test",
        apiId: "id1",
        installedClients: {},
        providers: [
          {
            id: "tako-default",
            name: "Tako",
            type: "tako",
            apiKey: "cr_test",
            baseUrl: "https://tako.shiroha.tech",
            supportedClients: ["agy"],
            builtin: true,
          },
        ],
        defaultProviderId: "tako-default",
      }),
    );

    const fs = await import("node:fs/promises");
    await fs.mkdir(takoHome, { recursive: true });
    await fs.copyFile(join(tmp, "setup.json"), join(takoHome, "config.json"));

    const indexPath = join(import.meta.dir, "..", "src", "index.ts");
    const proc = Bun.spawn([process.execPath, indexPath, "agy", "--help"], {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        TAKO_HOME: takoHome,
        TAKO_DEV: "1",
        TAKO_SKIP_AGY_FEEDBACK_PRESET: "1",
        AGY_PATH: mockAgy,
      },
    });
    const [stdout, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("AGY_NATIVE_HELP");
    expect(stdout).not.toContain("tako skill list");
    const receivedArgs = (await fs.readFile(argsFile, "utf8")).trim().split("\n");
    expect(receivedArgs).toContain("--help");
  });

  it("supports initialRekeyProviderId in ProviderMenuView for custom (non-builtin) providers", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tako-rekey-"));
    tempDirs.push(tmp);
    const script = `
      import "./src/clients";
      import { addProvider, getProviders } from "./src/providers";
      import { createProviderMenuTestHarness } from "./src/ui/tui/providers-view";

      const created = await addProvider({
        name: "My Custom Gateway",
        type: "custom",
        apiKey: "sk-old-key",
        baseUrl: "https://example.com/v1",
        model: "claude-opus-4-6",
        supportedClients: ["claude-code", "agy"],
      });

      let doneCalled = false;
      const h = createProviderMenuTestHarness({
        initialClientId: "agy",
        initialRekeyProviderId: created.id,
        onDone: () => { doneCalled = true; },
      });

      const deadline = Date.now() + 1500;
      while (Date.now() < deadline && h.ctrl.screen !== "add-key") {
        await Bun.sleep(25);
      }
      h.app.type("sk-brand-new-key");
      h.app.press("enter");
      const saveDeadline = Date.now() + 1500;
      while (Date.now() < saveDeadline && !doneCalled) {
        await Bun.sleep(25);
      }
      h.dispose();

      const after = await getProviders();
      const updated = after.find((p) => p.id === created.id);
      console.log(JSON.stringify({ doneCalled, apiKey: updated?.apiKey, baseUrl: updated?.baseUrl }));
    `;
    const proc = Bun.spawn([process.execPath, "-e", script], {
      cwd: join(import.meta.dir, ".."),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, TAKO_HOME: tmp, TAKO_DEV: "1" },
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.trim().split("\n").pop()!);
    expect(parsed).toEqual({
      doneCalled: true,
      apiKey: "sk-brand-new-key",
      baseUrl: "https://example.com/v1",
    });
  });
});
