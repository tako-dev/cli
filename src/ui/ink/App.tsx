/**
 * Tako CLI 根组件 — 单 Ink 实例，状态路由
 *
 * Ink 推荐模式：一个 render() 调用，用 React state 切换视图，
 * Ink 自动原地替换输出，无残留。
 *
 * 日志通过 setLogHandler 注入到 Ink 组件状态，不再直接写 console。
 */

import React, { useState, useCallback, useEffect, useRef } from "react";
import { render, Box, Text } from "ink";
import { LauncherView, type LauncherResult } from "./views/LauncherView";
import { ProviderMenuView } from "./views/ProviderMenuView";
import { StatsViewComponent } from "./views/StatsView";
import { ApiKeyInputView } from "./views/ApiKeyInputView";
import { LanguageSelectView } from "./views/LanguageSelectView";
import { KeySetupGuide, shouldShowKeyGuide, dismissKeyGuide, type GuideAction } from "./views/KeySetupGuide";
import { ClientVersionView } from "./views/ClientVersionView";
import { AgentsView } from "./views/AgentsView";
import { SeatMenuView } from "./views/SeatMenuView";
import { setLogHandler, resetLogHandler } from "../../logger";
import { enterAlternateScreen, leaveAlternateScreen } from "../../terminal-control";

type View = "launcher" | "providers" | "stats" | "config" | "language" | "key-guide" | "client-versions" | "agents" | "seats";

interface LogEntry { id?: number; text: string; type: "info" | "warn" | "error" | "success" | "spin" }

interface AppProps {
  onLaunch: (result: LauncherResult) => void;
  onExit: () => void;
  initialView?: View;
  initialSessionSearch?: boolean;
}

function App({ onLaunch, onExit, initialView = "launcher", initialSessionSearch = false }: AppProps) {
  const [view, setView] = useState<View>(initialView);
  const [providerNav, setProviderNav] = useState<{ clientId?: string; rekeyProviderId?: string }>({});
  const [seatProjectPath, setSeatProjectPath] = useState<string | undefined>(undefined);
  const [versionNav, setVersionNav] = useState<{ clientId?: string; returnTo: View }>({
    returnTo: "providers",
  });
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 首次渲染时检查是否需要展示 Key 引导
  const checkedRef = useRef(false);
  useEffect(() => {
    if (checkedRef.current || initialView !== "launcher") return;
    checkedRef.current = true;
    shouldShowKeyGuide().then((show) => { if (show) setView("key-guide"); });
  }, [initialView]);

  // 自动清除非进行中的日志，保留活跃 spin 进度条不被 5s 超时清掉
  const scheduleLogClear = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setLogs((prev) => prev.filter((e) => e.type === "spin"));
    }, 5000);
  }, []);

  const pushLog = useCallback((entry: LogEntry) => {
    setLogs((prev) => [...prev.slice(-4), entry]); // 最多保留5条
    scheduleLogClear();
  }, [scheduleLogClear]);

  // 注入 Ink 日志处理器
  useEffect(() => {
    let nextSpinId = 0;
    setLogHandler({
      info: (msg) => pushLog({ text: msg, type: "info" }),
      warn: (msg) => pushLog({ text: msg, type: "warn" }),
      error: (msg) => pushLog({ text: msg, type: "error" }),
      success: (msg) => pushLog({ text: msg, type: "success" }),
      spin: (msg) => {
        const id = ++nextSpinId;
        pushLog({ id, text: msg, type: "spin" });
        return {
          stop: (m?: string) => {
            // 移除 spin entry，必要时换成 success
            setLogs((prev) => {
              const next = prev.filter((e) => e.id !== id);
              if (m) next.push({ text: m, type: "success" });
              return next.slice(-5);
            });
            scheduleLogClear();
          },
          update: (m: string) => {
            setLogs((prev) => prev.map((e) => (e.id === id ? { ...e, text: m } : e)));
            scheduleLogClear();
          },
        };
      },
    });
    return () => resetLogHandler();
  }, [pushLog, scheduleLogClear]);

  const goBack = useCallback(() => setView("launcher"), []);

  const LOG_COLOR: Record<string, string> = {
    info: "cyan", warn: "yellow", error: "red", success: "green", spin: "yellow",
  };
  const LOG_ICON: Record<string, string> = {
    info: "ℹ", warn: "⚠", error: "✗", success: "✓", spin: "⏳",
  };

  const content = (() => {
    switch (view) {
      case "launcher":
        return (
          <LauncherView
            initialSessionSearch={initialSessionSearch}
            onResult={(result) => {
              switch (result.type) {
                case "launch": onLaunch(result); break;
                case "seats":
                  setSeatProjectPath(result.projectPath);
                  setView("seats");
                  break;
                case "seat-launch": onLaunch(result); break;
                case "agent": setView("agents"); break;
                case "providers":
                  setProviderNav({
                    clientId: result.clientId,
                    rekeyProviderId: result.rekeyProviderId,
                  });
                  setView("providers");
                  break;
                case "client-versions":
                  setVersionNav({ clientId: result.clientId, returnTo: "launcher" });
                  setView("client-versions");
                  break;
                case "stats": setView("stats"); break;
                case "config": setView("config"); break;
                case "language": setView("language"); break;
                case "exit": onExit(); break;
              }
            }}
          />
        );
      case "providers":
        return (
          <ProviderMenuView
            initialClientId={providerNav.clientId}
            initialRekeyProviderId={providerNav.rekeyProviderId}
            onDone={(action, clientId) => {
              if (action === "client-versions") {
                setVersionNav({
                  clientId: clientId ?? providerNav.clientId,
                  returnTo: "providers",
                });
                setView("client-versions");
              } else {
                setProviderNav({});
                goBack();
              }
            }}
          />
        );
      case "agents":
        return <AgentsView onDone={goBack} />;
      case "seats":
        return (
          <SeatMenuView
            projectPath={seatProjectPath}
            onBack={goBack}
            onLaunch={(action) => onLaunch({ type: "seat-launch", ...action })}
          />
        );
      case "client-versions":
        return (
          <ClientVersionView
            initialClientId={versionNav.clientId}
            onDone={() => setView(versionNav.returnTo)}
          />
        );
      case "stats":
        return <StatsViewComponent onExit={goBack} />;
      case "config":
        return <ApiKeyInputView isReconfigure onDone={goBack} />;
      case "language":
        return <LanguageSelectView onDone={goBack} />;
      case "key-guide":
        return (
          <KeySetupGuide
            onDone={(action: GuideAction) => {
              if (action === "configure") {
                setView("config");
              } else {
                dismissKeyGuide(action).then(() => setView("launcher"));
              }
            }}
          />
        );
    }
  })();

  return (
    <Box flexDirection="column">
      {/* 日志区 — 显示在视图上方 */}
      {logs.length > 0 && (
        <Box flexDirection="column" paddingX={2}>
          {logs.map((entry, i) => (
            <Text key={i} color={LOG_COLOR[entry.type]} dimColor={entry.type === "info"}>
              {LOG_ICON[entry.type]} {entry.text}
            </Text>
          ))}
        </Box>
      )}
      {content}
    </Box>
  );
}

export type { LauncherResult };

/**
 * 启动 Ink App，返回 Promise
 */
export function startApp(options: { initialSessionSearch?: boolean } = {}): Promise<LauncherResult | null> {
  return new Promise((resolve) => {
    let instance: ReturnType<typeof render> | null = null;
    let settled = false;
    let altActive = enterAlternateScreen(process.stdout);

    const leaveAlt = () => {
      if (!altActive) return;
      altActive = false;
      leaveAlternateScreen(process.stdout);
    };

    const onProcessExit = () => leaveAlt();
    const onSigInt = () => {
      cleanup();
      resolve(null);
    };
    const onSigTerm = () => {
      cleanup();
      resolve(null);
    };

    function restoreStdin() {
      try {
        // 必须移除 ALL 事件监听器，否则残留的 listener 会和子进程争抢 stdin
        // Ink 内部可能挂载了 data / keypress / readable 等多种监听器
        process.stdin.removeAllListeners();
        if (process.stdin.isTTY) process.stdin.setRawMode(false);
        process.stdin.pause();
        // unref 确保 stdin 不阻止进程退出
        process.stdin.unref();
      } catch { /* ignore */ }
    }

    function cleanup() {
      if (settled) return;
      settled = true;
      process.off("exit", onProcessExit);
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
      instance?.clear();
      instance?.unmount();
      instance = null;
      leaveAlt();
      restoreStdin();
      resetLogHandler();
    }

    function handleLaunch(result: LauncherResult) {
      if (settled) return;
      cleanup();
      resolve(result);
    }

    function handleExit() {
      if (settled) return;
      cleanup();
      resolve(null);
    }

    process.once("exit", onProcessExit);
    process.once("SIGINT", onSigInt);
    process.once("SIGTERM", onSigTerm);

    instance = render(
      <App onLaunch={handleLaunch} onExit={handleExit} initialSessionSearch={options.initialSessionSearch} />
    );
  });
}

/**
 * 首次配置 API Key（无其他 Provider 时）
 */
export function startApiKeySetup(): Promise<boolean> {
  return new Promise((resolve) => {
    let instance: ReturnType<typeof render> | null = null;
    let settled = false;
    let altActive = enterAlternateScreen(process.stdout);

    const leaveAlt = () => {
      if (!altActive) return;
      altActive = false;
      leaveAlternateScreen(process.stdout);
    };

    const onProcessExit = () => leaveAlt();
    const onSigInt = () => {
      cleanup();
      resolve(false);
    };
    const onSigTerm = () => {
      cleanup();
      resolve(false);
    };
    const cleanup = () => {
      if (settled) return;
      settled = true;
      process.off("exit", onProcessExit);
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
      instance?.clear();
      instance?.unmount();
      instance = null;
      leaveAlt();
      try {
        process.stdin.removeAllListeners();
        if (process.stdin.isTTY) process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stdin.unref();
      } catch { /* ignore */ }
    };

    process.once("exit", onProcessExit);
    process.once("SIGINT", onSigInt);
    process.once("SIGTERM", onSigTerm);

    instance = render(
      <ApiKeyInputView
        isReconfigure={false}
        onDone={(ok) => {
          if (settled) return;
          cleanup();
          resolve(ok ?? false);
        }}
      />
    );
  });
}
