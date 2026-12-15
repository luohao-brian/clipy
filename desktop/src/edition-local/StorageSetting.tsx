import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { InlineSelect, SettingRow } from "../components/recorder/ui";

type Mode = "light" | "full";
export function StorageSetting() {
  const [mode, setMode] = useState<Mode>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    void invoke<Mode>("get_recording_storage").then(setMode).catch(() => setError("无法读取保存方式"));
  }, []);
  async function choose(next: Mode) {
    setBusy(true);
    setError("");
    try {
      await invoke("set_recording_storage", { mode: next });
      setMode(next);
    } catch {
      setError("保存失败，仍使用原设置");
    } finally {
      setBusy(false);
    }
  }
  return <SettingRow title="保存方式"
    subtitle={error || (mode === "light" ? "处理成功后删除原始 MP4，保留 AREC、截图和 JSON。" :
      mode === "full" ? "保留原始 MP4、AREC、截图和 JSON。" : undefined)}
    trailing={mode && <fieldset disabled={busy}>
      <InlineSelect<Mode> ariaLabel="保存方式" value={mode} onChange={(next) => void choose(next)}
        items={[{ value: "light", label: "轻量模式" }, { value: "full", label: "完整模式" }]} />
    </fieldset>} />;
}
