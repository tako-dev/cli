# statusline 模块设计

## 概述

Tako 把 `tako statusline` 注入 Claude Code 的 `settings.json`。Claude Code 每次刷新
状态栏时通过 stdin 传一份 JSON，Tako 渲染成单行：目录、git、模型、上下文、额度。

`⚡%` 不是 Claude Code 的 `used_percentage`，而是「距离自动压缩还剩多少」。
0% 对齐 Claude Code 的 compaction 触发点，不是模型物理上下文上限。

## 源文件

- `src/statusline/index.ts` - segment 注册和命令入口
- `src/statusline/inject.ts` - 注入/移除 Claude Code `statusLine` 配置
- `src/statusline/renderer.ts` - 单行拼接
- `src/statusline/segments/context.ts` - 上下文窗口和压缩阈值
- `src/statusline/segments/{directory,git,model,quota}.ts` - 其它 segment
- `src/statusline/types.ts` - Claude Code stdin 数据结构

## Claude Code 输入

`context_window` 里已经包含：

- `context_window_size`：当前模型的实际窗口（Claude Code 解析后的值）
- `current_usage`：最近一次 API 调用的 input / cache 读写 token
- `used_percentage` / `remaining_percentage`：Claude Code 自己按窗口算好的百分比

旧版本 Claude Code 可能没有 `context_window`，此时才回落到 transcript 解析。

## 上下文百分比

窗口优先级：

1. `context_window.context_window_size`
2. `TAKO_MODEL_CONTEXT_WINDOW`（Tako 启动 env）
3. models.dev / bundled catalog
4. 200K

自动压缩窗口再被 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 夹一次（取较小值），与 Claude
Code 的 `jb()` 行为一致。

阈值对齐 Claude Code 2.1.x：

```
threshold = window - min(maxOutputTokens, 20000) - 13000
```

statusline input 不带 `maxOutputTokens`，默认按 20000 上限算。

⚠️ 不要用 `min(usable - 20%, usable - 13000)`：那是 Claude Code 的
**precompute** 阈值（提前预计算摘要），不是真正触发 compaction 的阈值。旧实现
抄错后，1M 窗口会在约 793K 就显示 0%，而 Claude Code 实际到 967K 才压缩。

## 额度与超时约束

宿主 CLI（如 Antigravity / `agy`）对自定义 statusline 命令施加 5 秒硬超时，超时直接 `SIGKILL` 并在 TUI 报 `Statusline Error`。

- **Provider 解析（`resolveStatusLineProvider`）**：按 `clientId`（`antigravity` → `agy`，其余 → `claude-code`）按「客户端显式绑定 → 兼容的默认 Provider → 第一个兼容 Provider」解析，不会把不兼容的默认 Provider（例如 `codex-subscription`）误用于 `agy` / `claude-code` 去发无效网络请求。
- **网络预算（`STATUSLINE_QUOTA_TIMEOUT_MS = 2500`）**：`QuotaSegment` 调用 `getOfficialQuota(provider, { timeoutMs: 2500, skipCodexRpc: true })`，保证单次 statusline 刷新在最坏情况下也远早于宿主 5 秒强杀上限完成并落盘缓存，避免连续超时弹窗。

## 命令生成（Windows cmd /C 兼容）

`statusLine.command` 由 `buildStatusLineCommand()` 生成，同时写入 Claude Code 与
Antigravity（`~/.gemini/antigravity-cli/settings.json`）的 `settings.json`。
antigravity-cli 用 Go `exec.Command("cmd", "/C", command)` 执行：Go 把整个命令
字符串包进一对双引号，内部 `"` 转义成 `\"`。cmd.exe 的引号解析把 `\"` 当字面量，
于是套了双引号的路径会被当成命令名报 `is not recognized`；另外 cmd 执行批处理
路径要求反斜杠，正斜杠同样失败。

因此 Windows 下生成的命令一律**不套双引号**、路径用反斜杠；路径含空格或 cmd
元字符（`& | < > ^ % ! "`）时逐字符加 `^` 转义，例如
`C:\Users\First^ Last\.tako\bin\tako.cmd statusline`。POSIX 仍保持
`"<path>" statusline` 不变。

重新执行配置时，旧的坏值（`"C:/Users/.../tako.cmd" statusline`）经
`isTakoStatusLineCommand` 规范化比较（剥引号、去 `^`、统一分隔符、忽略大小写）
仍判为 Tako 自有配置，会被平滑覆盖成修复后的写法；不指向 tako bin 的用户自定义
statusLine 不受影响。

## 依赖

- `src/models/` - models.dev / bundled 模型目录
- `src/quota/` - 额度 segment 的缓存与有界超时拉取

## 已有测试

- `tests/unit.statusline-context.test.ts` - 窗口优先级、压缩阈值、剩余百分比
- `tests/unit.agy-statusline.test.ts` - Antigravity 字段解析、兼容 provider 解析与配额超时防强杀回归
- `tests/unit.statusline-command.test.ts` - Windows 命令生成（无空格 / 含空格 / cmd 元字符）、POSIX 零回归、旧坏值覆盖
