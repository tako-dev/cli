import type { Dispatch, SetStateAction } from "react";
import type { LaunchOption } from "../../../clients";
import { resolveProviderContext, setClientProvider } from "../../../providers";
import { normalizeSessionSearchInput } from "../../../sessions/input";
import { EXPLICIT_DEFAULT_MODEL_SENTINEL } from "../../shared/launch-options";
import { resolveModelPickerEntries } from "../../shared/model-picker";
import type { LauncherClientData, LauncherResult } from "../../shared/types";

export function handleProviderPickerInput(opts: {
  input: string;
  key: { escape?: boolean; upArrow?: boolean; downArrow?: boolean; return?: boolean };
  provs: LauncherClientData["providers"];
  pickerIdx: number;
  current: LauncherClientData;
  zh: boolean;
  setPickingProvider: (v: boolean) => void;
  setPickerIdx: Dispatch<SetStateAction<number>>;
  setProvIdx: (v: number) => void;
  setProvMsg: (v: string) => void;
  onResult: (r: LauncherResult) => void;
}): void {
  const { input, key, provs, pickerIdx, current, zh } = opts;
  const pickerLen = provs.length + 1;
  if (key.escape || input === "q") { opts.setPickingProvider(false); return; }
  if (key.upArrow) { opts.setPickerIdx((p) => (p > 0 ? p - 1 : pickerLen - 1)); return; }
  if (key.downArrow) { opts.setPickerIdx((p) => (p < pickerLen - 1 ? p + 1 : 0)); return; }
  if (input === "k") {
    const prov = pickerIdx < provs.length ? provs[pickerIdx] : undefined;
    if (prov && prov.type !== "claude-subscription" && prov.type !== "codex-subscription") {
      opts.setPickingProvider(false);
      opts.onResult({ type: "providers", clientId: current.client.id, rekeyProviderId: prov.id });
    }
    return;
  }
  if (input === "m") {
    opts.setPickingProvider(false);
    opts.onResult({ type: "providers", clientId: current.client.id });
    return;
  }
  if (key.return) {
    if (pickerIdx < provs.length) {
      const prov = provs[pickerIdx];
      opts.setProvIdx(pickerIdx);
      (async () => {
        await setClientProvider(current.client.id, prov.id);
        if (current.client.setupConfigFiles) {
          try {
            await current.client.setupConfigFiles(resolveProviderContext(prov));
          } catch {
            opts.setProvMsg(zh ? "⚠ 配置同步失败" : "⚠ Config sync failed");
            setTimeout(() => opts.setProvMsg(""), 2500);
            return;
          }
        }
        current.activeProvIdx = pickerIdx;
        opts.setProvMsg(zh ? `✓ 已绑定 ${prov.name}` : `✓ Bound ${prov.name}`);
        setTimeout(() => opts.setProvMsg(""), 2000);
      })();
      opts.setPickingProvider(false);
    } else {
      opts.setPickingProvider(false);
      opts.onResult({ type: "providers", clientId: current.client.id });
    }
  }
}

export function handleGroupPickerInput(opts: {
  input: string;
  key: {
    escape?: boolean;
    upArrow?: boolean;
    downArrow?: boolean;
    return?: boolean;
    backspace?: boolean;
    delete?: boolean;
    ctrl?: boolean;
    meta?: boolean;
  };
  pickingGroup: string;
  options: LaunchOption[];
  pickCounts: Record<string, number>;
  modelQuery: string;
  pickerIdx: number;
  zh: boolean;
  setPickingGroup: (v: string | null) => void;
  setModelQuery: Dispatch<SetStateAction<string>>;
  setPickerIdx: Dispatch<SetStateAction<number>>;
  setEnabled: Dispatch<SetStateAction<Set<string>>>;
}): void {
  const { input, key, pickingGroup, options, pickCounts, modelQuery, pickerIdx, zh } = opts;
  const groupOpts = options.filter((o) => o.group === pickingGroup);
  const isModelGroup = pickingGroup === "model";
  const modelEntries = isModelGroup ? resolveModelPickerEntries(groupOpts, pickCounts, modelQuery, zh) : [];
  const pickerLen = isModelGroup ? modelEntries.length : groupOpts.length + 1;

  if (key.escape || (!isModelGroup && input === "q")) {
    opts.setPickingGroup(null);
    opts.setModelQuery("");
    return;
  }
  if (key.upArrow) {
    if (pickerLen === 0) return;
    opts.setPickerIdx((p) => (p > 0 ? p - 1 : pickerLen - 1));
    return;
  }
  if (key.downArrow) {
    if (pickerLen === 0) return;
    opts.setPickerIdx((p) => (p < pickerLen - 1 ? p + 1 : 0));
    return;
  }
  if (key.return) {
    if (isModelGroup) {
      const picked = modelEntries[pickerIdx];
      if (!picked) return;
      if (picked.kind === "default") {
        opts.setEnabled((prev) => {
          const next = new Set(prev);
          for (const o of groupOpts) next.delete(o.id);
          next.add(EXPLICIT_DEFAULT_MODEL_SENTINEL);
          return next;
        });
      } else if (picked.option) {
        const optId = picked.option.id;
        opts.setEnabled((prev) => {
          const next = new Set(prev);
          for (const o of groupOpts) next.delete(o.id);
          next.delete(EXPLICIT_DEFAULT_MODEL_SENTINEL);
          next.add(optId);
          return next;
        });
      }
    } else if (pickerIdx === 0) {
      opts.setEnabled((prev) => {
        const next = new Set(prev);
        for (const o of groupOpts) next.delete(o.id);
        return next;
      });
    } else {
      const picked = groupOpts[pickerIdx - 1];
      if (picked) {
        opts.setEnabled((prev) => {
          const next = new Set(prev);
          for (const o of groupOpts) next.delete(o.id);
          next.add(picked.id);
          return next;
        });
      }
    }
    opts.setPickingGroup(null);
    opts.setModelQuery("");
    return;
  }
  if (isModelGroup) {
    if (key.backspace || key.delete) {
      opts.setModelQuery((value) => value.slice(0, -1));
      opts.setPickerIdx(0);
      return;
    }
    const searchInput = normalizeSessionSearchInput(input, key);
    if (searchInput) {
      opts.setModelQuery((value) => value + searchInput);
      opts.setPickerIdx(0);
    }
  }
}
