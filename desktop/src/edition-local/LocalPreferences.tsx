import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { MeetingSettings } from "../components/recorder/MeetingSettings";
import { SettingRow } from "../components/recorder/ui";

type Credential = { slot: string; label: string; configured: boolean };
type Provider = {
  id: string;
  name: string;
  model: string;
  models: [string, string][];
  speech: string;
  credentials: Credential[];
};
type State = { activeProvider: string | null; providers: Provider[]; error?: string | null };
type Draft = { model?: string; keys?: Record<string, string> };
type Change =
  | { action: "select"; provider: string }
  | { action: "save"; provider: string; model: string; keys: Record<string, string>; recover?: boolean };

const field = "block w-full select-text rounded-xl border border-subtle bg-row px-3 py-2 text-[13px] font-medium text-ink-text outline-none focus:ring-2 focus:ring-sheet-link";

function dirty(p: Provider, draft?: Draft) {
  return (draft?.model !== undefined && draft.model !== p.model) ||
    p.credentials.some(({ slot }) => !!draft?.keys?.[slot]?.trim());
}

const columns = "grid grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)_64px] items-center gap-2";
function ProviderList({ saved, drafts, onOpen, onSelect }: {
  saved: State; drafts: Record<string, Draft>; onOpen: (id: string) => void; onSelect: (id: string) => void;
}) {
  return (
    <section className="border-b border-subtle px-5 py-4">
      <h2 className="mb-3 text-[14px] font-semibold">服务商</h2>
      <div className="overflow-hidden rounded-xl border border-subtle">
        <div aria-hidden="true" className="flex items-center border-b border-subtle bg-row text-[12px] font-semibold text-ink-secondary">
          <div className={columns + " min-w-0 flex-1 py-2 pl-3"}>
            <span>接入点</span><span>文本模型</span><span className="text-center">密钥</span>
          </div>
          <span className="w-16 text-center">当前</span>
        </div>
        <ul role="list" aria-label="接入点列表">
          {saved.providers.map((p) => {
            const current = saved.activeProvider === p.id;
            const configured = p.credentials.every((c) => c.configured);
            const changed = dirty(p, drafts[p.id]);
            const label = p.models.find(([id]) => id === p.model)?.[1] || "请选择";
            return (
              <li key={p.id} className="flex items-stretch border-b border-subtle last:border-0">
                <button type="button" aria-label={"配置" + p.name} title={"配置" + p.name} onClick={() => onOpen(p.id)}
                  className={columns + " min-w-0 flex-1 py-3 pl-3 text-left hover:bg-row focus-visible:bg-row"}>
                  <span className="flex min-w-0 items-center gap-1.5">
                    <svg className="shrink-0 text-ink-secondary" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                      <path d="m4 2 4 4-4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
                    </svg>
                    <span className="truncate font-semibold">{p.name}</span>
                  </span>
                  <span className="truncate text-[12px] text-ink-secondary" title={label}>{label}</span>
                  <span className={"text-center text-[12px] " + (changed ? "text-flash-600" : "text-ink-secondary")}>
                    {changed ? "未保存" : configured ? "已配置" : "待配置"}
                  </span>
                </button>
                <label className="flex w-16 shrink-0 items-center justify-center hover:bg-row"
                  title={current ? "使用中" : changed || !configured ? "请先打开接入点并保存配置" : "设为当前服务"}>
                  <input type="radio" name="active-provider" className="h-4 w-4 cursor-pointer accent-flash-500 disabled:cursor-default"
                    aria-label={"使用" + p.name} checked={current}
                    disabled={!!saved.error || (!current && (!configured || changed))}
                    onChange={() => { if (!current) onSelect(p.id); }} />
                </label>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}

function KeyField({ slot, label, saved, value, onChange, onError }: {
  slot: string; label: string; saved: boolean; value: string; onChange: (key: string) => void; onError: (message: string) => void;
}) {
  const [visible, setVisible] = useState(false);
  const [revealed, setRevealed] = useState("");
  const [authenticating, setAuthenticating] = useState(false);
  function hideKey() {
    setRevealed("");
    setVisible(false);
  }
  useEffect(() => {
    if (!visible) return;
    const timer = window.setTimeout(hideKey, 15000);
    window.addEventListener("blur", hideKey);
    document.addEventListener("visibilitychange", hideKey);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("blur", hideKey);
      document.removeEventListener("visibilitychange", hideKey);
    };
  }, [visible]);

  async function toggle() {
    if (visible) return hideKey();
    if (value) return setVisible(true);
    if (!saved || authenticating) return;
    setAuthenticating(true);
    onError("");
    try {
      const secret = await invoke<string>("reveal_agent_plan_key", { slot });
      if (document.visibilityState !== "hidden" && document.hasFocus()) {
        setRevealed(secret);
        setVisible(true);
      }
    } catch (e) {
      onError(String(e));
    } finally {
      setAuthenticating(false);
    }
  }
  return (
    <div>
      <label className="block font-semibold" htmlFor={slot + "-key"}>{label}
        <span className="ml-2 text-[12px] font-medium text-ink-secondary">{saved ? "已配置" : "待配置"}</span>
      </label>
      <div className="relative mt-1.5">
        <input id={slot + "-key"} className={field + " pr-12"} type={visible ? "text" : "password"}
          placeholder={saved ? "留空不变" : "输入密钥"}
          value={revealed || value} autoComplete="off" autoCapitalize="none" spellCheck={false}
          readOnly={!!revealed} disabled={authenticating} maxLength={512}
          onChange={(e) => onChange(e.target.value)} />
        <button type="button" aria-label={(visible ? "隐藏" : "显示") + label} aria-pressed={visible}
          title={visible ? "隐藏密钥" : value ? "显示输入的密钥" : "验证本机身份后查看已保存的密钥"}
          onClick={() => void toggle()} disabled={authenticating || (!value && !saved)}
          className="absolute inset-y-0 right-1 flex w-10 items-center justify-center rounded-xl text-ink-secondary hover:text-ink-text disabled:opacity-40">
          <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
            <circle cx="12" cy="12" r="3" />
            {visible && <path d="m3 3 18 18" />}
          </svg>
        </button>
      </div>
      {(visible || authenticating) && <p className="mt-1 text-[12px] text-ink-secondary">
        {authenticating ? "请完成 macOS 身份验证" : "15 秒后或切换窗口时自动隐藏"}
      </p>}
    </div>
  );
}

function ProviderEditor({ provider, draft, current, recover, onEdit, onBack, onDiscard, onSave, onError }: {
  provider: Provider; draft: Draft; current: boolean; recover: boolean;
  onEdit: (draft: Draft) => void; onBack: () => void; onDiscard: () => void;
  onSave: (change: Change) => void; onError: (message: string) => void;
}) {
  const model = draft.model ?? provider.model;
  const keys = draft.keys ?? {};
  const ready = provider.models.some(([id]) => id === model) && provider.credentials.every(({ slot, configured }) => configured || keys[slot]?.trim());
  function save() {
    if (!ready) return;
    const updates = Object.fromEntries(provider.credentials
      .filter(({ slot }) => keys[slot]?.trim()).map(({ slot }) => [slot, keys[slot].trim()]));
    onSave({ action: "save", provider: provider.id, model, keys: updates, ...(recover ? { recover: true } : {}) });
  }
  return (
    <form onSubmit={(e) => { e.preventDefault(); save(); }} className="px-5 py-4">
      <button type="button" className="mb-3 flex items-center gap-1 text-[12px] font-medium text-ink-secondary hover:text-ink-text"
        aria-label="返回接入点列表" onClick={onBack}>
        <svg width="13" height="13" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <path d="M9 2 4 7l5 5" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6"/>
        </svg>
        接入点
      </button>
      <div className="flex items-center gap-2">
        <h2 className="text-[17px] font-bold">{provider.name}</h2>
        {current && <span className="text-[12px] font-semibold text-flash-600">使用中</span>}
      </div>
      <section className="space-y-3 border-b border-subtle py-3">
        {provider.credentials.map(({ slot, label, configured }) =>
          <KeyField key={slot} slot={slot} label={label} saved={configured} value={keys[slot] || ""}
            onError={onError} onChange={(key) => onEdit({ ...draft, keys: { ...keys, [slot]: key } })} />
        )}
      </section>
      <section className="space-y-1.5 py-3">
        <label htmlFor="provider-model" className="block text-[14px] font-bold">文本模型</label>
        <select id="provider-model" aria-label="文本模型" className={field} value={model}
          onChange={(e) => onEdit({ ...draft, model: e.target.value })}>
          {provider.models.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </section>
      <div className="flex flex-wrap items-center justify-between gap-1 border-t border-subtle py-3">
        <h3 className="text-[14px] font-bold">语音识别</h3>
        <span className="text-[12px] text-ink-secondary">{provider.speech}</span>
      </div>
      <div className="flex items-center gap-4 pt-1">
        <button type="submit" disabled={!ready} className="shrink-0 rounded-xl bg-flash-500 px-4 py-2 font-bold text-white disabled:opacity-50">
          {recover ? "修复并使用此配置" : "保存配置"}
        </button>
        {dirty(provider, draft) && <button type="button" onClick={onDiscard} className="text-ink-secondary">放弃更改</button>}
      </div>
    </form>
  );
}

export function LocalPreferences() {
  const [saved, setSaved] = useState<State>();
  const [editing, setEditing] = useState<string>();
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    invoke<State>("get_agent_plan").then((p) => {
      if (active) setSaved(p);
    }).catch(() => { if (active) setError("无法读取服务商配置"); });
    return () => { active = false; };
  }, []);

  if (!saved) return <p role="status" className="p-5 text-[13px]">{error || "正在读取服务商配置…"}</p>;
  const provider = saved.providers.find((p) => p.id === editing);
  const active = saved.providers.find((p) => p.id === saved.activeProvider);
  const clearStatus = () => { setMessage(""); setError(""); };
  function navigate(id?: string) { clearStatus(); setEditing(id); }
  function discard(id: string) {
    setDrafts((previous) => { const next = { ...previous }; delete next[id]; return next; });
  }
  async function apply(change: Change) {
    if (busy) return;
    setBusy(true);
    clearStatus();
    try {
      const next = await invoke<State>("save_agent_plan", { change });
      if (next.error) throw new Error(next.error);
      setSaved(next);
      const name = next.providers.find((p) => p.id === next.activeProvider)?.name;
      if (change.action === "save") {
        discard(change.provider);
        setEditing(undefined);
        setMessage("已保存" + provider?.name);
      } else {
        setMessage("当前使用" + name);
      }
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }

  return (
    <>
      <fieldset disabled={busy} className="min-w-0 text-[13px]">
        {saved.error && <p role="alert" className="px-5 pt-3 text-[12px] text-flash-600">{saved.error}</p>}
        {provider ? <ProviderEditor key={provider.id} provider={provider} draft={drafts[provider.id] || {}}
          current={provider.id === saved.activeProvider} recover={!!saved.error}
          onBack={() => navigate()} onDiscard={() => { discard(provider.id); navigate(); }}
          onError={setError} onSave={apply}
          onEdit={(draft) => { clearStatus(); setDrafts({ ...drafts, [provider.id]: draft }); }} /> :
          <ProviderList saved={saved} drafts={drafts} onOpen={navigate}
            onSelect={(id) => void apply({ action: "select", provider: id })} />}
        {(busy || error || message) && <p role="status" className={"px-5 py-2 text-[12px] " + (error ? "text-flash-600" : "text-ink-secondary")}>
          {busy ? "正在保存…" : error || message}
        </p>}
      </fieldset>
      {!provider && <>
        <SettingRow title="语音识别" trailing={<span className="text-[12px] text-ink-secondary">{active?.speech ?? "未配置"}</span>} />
        <MeetingSettings key={saved.activeProvider} />
        <details className="border-b border-subtle px-5 py-3 text-[13px]">
          <summary className="cursor-pointer font-semibold">数据与隐私</summary>
          <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-2 text-[12px] text-ink-secondary">
            <dt>本机保存</dt><dd>AREC、截图、转写和操作记录，原片按保存方式保留</dd>
            <dt>音频</dt><dd className="select-text">openspeech.bytedance.com</dd>
            <dt>转写和操作信息</dt><dd className="select-text">ark.cn-beijing.volces.com</dd>
          </dl>
        </details>
      </>}
    </>
  );
}
