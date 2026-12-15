// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { LocalPreferences } from "../src/edition-local/LocalPreferences";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../src/components/recorder/MeetingSettings", () => ({ MeetingSettings: () => null }));

let container: HTMLDivElement;
let root: Root;
const models = [
  ["doubao-seed-2-1-lite-260915", "豆包 Seed 2.1 Lite"],
  ["deepseek-v4-1-flash-261017", "DeepSeek V4.1 Flash"],
  ["glm-5-3-flash-260828", "GLM 5.3 Flash"],
];
const speech = "豆包流式语音识别 2.0 · 普通话（简体中文）";
const plan = { id: "ark-agent-plan", name: "方舟 Agent Plan", model: models[0][0], models, speech,
  credentials: [{ slot: "plan", label: "Agent Plan API Key", configured: true }] };
const api = { id: "ark-api", name: "方舟 API", model: models[1][0], models, speech,
  credentials: [{ slot: "api", label: "方舟 API Key（文本）", configured: false }, { slot: "speech", label: "豆包语音 X-Api-Key", configured: false }] };
const state = { activeProvider: plan.id, providers: [plan, api] };
async function click(selector: string) {
  await act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
}
const back = () => click('[aria-label="返回接入点列表"]');
const openProvider = (name: string) => click('[aria-label="配置' + name + '"]');
const submit = () => click('button[type=submit]');
function field(id: string) {
  return container.querySelector<HTMLInputElement>(id)!;
}
async function fill(id: string, value: string) {
  await act(async () => {
    const input = field(id);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.mocked(invoke).mockResolvedValue(state);
  await act(async () => root.render(createElement(LocalPreferences)));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

describe("本地版方舟配置", () => {
  it("只展示方舟、已配置状态、中文识别和真实的数据接收方", async () => {
    expect(invoke).toHaveBeenCalledExactlyOnceWith("get_agent_plan");
    expect(container.textContent).toContain("简体中文");
    expect(container.textContent).toContain("语音识别");
    expect(container.textContent).toContain("豆包流式语音识别 2.0");
    expect(container.textContent).toContain("文本模型");
    expect(container.textContent).toContain("已配置");
    expect(container.textContent).toContain("openspeech.bytedance.com");
    expect(container.textContent).toContain("ark.cn-beijing.volces.com");
    expect(container.textContent).not.toMatch(/clipy\.online|OpenAI|Deepgram|下载模型|登录/);
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("select")).toBeNull();
    expect(container.querySelectorAll('[role="list"] li')).toHaveLength(2);
    expect(field('[aria-label="使用方舟 Agent Plan"]').checked).toBe(true);
    expect(field('[aria-label="使用方舟 API"]').disabled).toBe(true);
    expect(container.textContent).not.toContain("启用方舟");
    await openProvider(plan.name);
    expect(container.querySelector("select")?.value).toBe(plan.model);
    expect(container.querySelector<HTMLInputElement>("input[type=password]")?.value).toBe("");
  });
  it("空密码只更新模型 ID", async () => {
    await openProvider(plan.name);
    await submit();
    expect(invoke).toHaveBeenLastCalledWith("save_agent_plan", { change: { action: "save", provider: plan.id, model: plan.model, keys: {} } });
    expect(container.textContent).toContain("已保存");
  });
  it("验证后临时显示已保存密钥，失焦时清除显示值，不写回模型设置", async () => {
    await openProvider(plan.name);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.mocked(invoke).mockResolvedValueOnce("test-saved-key");
    const eye = container.querySelector<HTMLButtonElement>("button[aria-label^=显示]")!;
    await act(async () => eye.click());
    expect(invoke).toHaveBeenLastCalledWith("reveal_agent_plan_key", { slot: "plan" });
    const field = container.querySelector<HTMLInputElement>("#plan-key")!;
    expect(field.type).toBe("text");
    expect(field.value).toBe("test-saved-key");
    expect(field.readOnly).toBe(true);
    await act(async () => { window.dispatchEvent(new Event("blur")); });
    expect(field.type).toBe("password");
    expect(field.value).toBe("");
    vi.restoreAllMocks();
  });
  it("临时显示的密钥在 15 秒后隐藏", async () => {
    await openProvider(plan.name);
    vi.useFakeTimers();
    try {
      const input = container.querySelector<HTMLInputElement>("#plan-key")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "test-draft");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => container.querySelector<HTMLButtonElement>("button[aria-label^=显示]")!.click());
      expect(input.type).toBe("text");
      await act(async () => { vi.advanceTimersByTime(15000); });
      expect(input.type).toBe("password");
      expect(input.value).toBe("test-draft");
      expect(invoke).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("替换密钥后清空输入框", async () => {
    await openProvider(plan.name);
    const input = container.querySelector<HTMLInputElement>("input[type=password]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "test-credential");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const eye = container.querySelector<HTMLButtonElement>("button[aria-label^=显示]")!;
    await act(async () => eye.click());
    expect(input.type).toBe("text");
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => eye.click());
    expect(input.type).toBe("password");
    await submit();
    expect(invoke).toHaveBeenLastCalledWith("save_agent_plan", { change: { action: "save", provider: plan.id, model: plan.model, keys: { plan: "test-credential" } } });
    await openProvider(plan.name);
    expect(field("#plan-key").value).toBe("");
  });
  it("列表选择与独立保存互不干扰，未保存的密钥不随选择发送", async () => {
    await openProvider(plan.name);
    await fill("#plan-key", "test-plan-secret");
    await back();
    expect(container.textContent).toContain("未保存");
    await openProvider(api.name);
    expect(field("#plan-key")).toBeNull();
    expect(field('#provider-model').value).toBe(models[1][0]);
    expect(field("button[type=submit]").disabled).toBe(true);
    await fill("#api-key", "test-text-secret");
    expect(field("button[type=submit]").disabled).toBe(true);
    await fill("#speech-key", "test-speech-secret");
    await act(async () => {
      const select = container.querySelector("select")!;
      select.value = models[2][0];
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(field("button[type=submit]").disabled).toBe(false);
    await back();
    expect(field('[aria-label="使用方舟 API"]').disabled).toBe(true);
    await openProvider(api.name);
    expect(field("#api-key").value).toBe("test-text-secret");
    expect(invoke).toHaveBeenCalledTimes(1);
    const updated = { ...state, providers: [plan, { ...api, model: models[2][0],
      credentials: api.credentials.map(c => ({ ...c, configured: true })) }] };
    vi.mocked(invoke).mockResolvedValueOnce(updated);
    await submit();
    expect(invoke).toHaveBeenLastCalledWith("save_agent_plan", { change: {
      action: "save", provider: api.id, model: models[2][0],
      keys: { api: "test-text-secret", speech: "test-speech-secret" },
    } });
    expect(container.textContent).toContain("已保存方舟 API");
    expect(field('[aria-label="使用方舟 Agent Plan"]').checked).toBe(true);
    expect(container.querySelector("li")?.textContent).toContain("未保存");
    await openProvider(api.name);
    expect(field("#api-key").value).toBe("");
    expect(field("#speech-key").value).toBe("");
    expect(field('#provider-model').value).toBe(models[2][0]);
    await back();
    vi.mocked(invoke).mockResolvedValueOnce({ ...updated, activeProvider: api.id });
    await click('[aria-label="使用方舟 API"]');
    expect(invoke).toHaveBeenLastCalledWith("save_agent_plan", { change: { action: "select", provider: api.id } });
    expect(field('[aria-label="使用方舟 API"]').checked).toBe(true);
    expect(field('[aria-label="使用方舟 Agent Plan"]').checked).toBe(false);
    await openProvider(plan.name);
    expect(field("#plan-key").value).toBe("test-plan-secret");
    expect(field("#plan-key").type).toBe("password");
  });
  it("服务商保存失败保留草稿和原服务，返回时自动隐藏密钥", async () => {
    await openProvider(plan.name);
    await fill("#plan-key", "test-credential");
    await click("button[aria-label^=显示]");
    expect(field("#plan-key").type).toBe("text");
    await back();
    await openProvider(api.name);
    await fill("#api-key", "test-api-key");
    await fill("#speech-key", "test-speech-key");
    vi.mocked(invoke).mockRejectedValueOnce("保存失败");
    await submit();
    expect(container.textContent).toContain("保存失败");
    expect(field("#api-key").value).toBe("test-api-key");
    await back();
    expect(field('[aria-label="使用方舟 Agent Plan"]').checked).toBe(true);
    await openProvider(plan.name);
    expect(field("#plan-key").type).toBe("password");
    expect(field("#plan-key").value).toBe("test-credential");
  });
  it("第三个接入点复用同一列表和详情，根据目录生成独立密钥、模型与语音说明", async () => {
    const extra = { id: "fixture", name: "本机测试", speech: "测试转写",
      model: "demo", models: [["demo", "测试型号"]], credentials: [{ slot: "fixture", label: "测试口令", configured: true }] };
    const response = { ...state, providers: [...state.providers, extra] };
    vi.mocked(invoke).mockResolvedValueOnce(response);
    await act(async () => root.render(createElement(LocalPreferences, { key: "fixture" })));
    expect(container.querySelectorAll("li")).toHaveLength(3);
    expect(container.querySelectorAll('input[type=radio]')).toHaveLength(3);
    expect(container.querySelectorAll("form")).toHaveLength(0);
    await openProvider(extra.name);
    expect(container.querySelectorAll("form")).toHaveLength(1);
    expect(container.querySelectorAll("button[type=submit]")).toHaveLength(1);
    expect(container.textContent).toContain(extra.speech);
    expect(container.textContent).toContain("测试口令");
    expect(container.textContent).not.toMatch(/方舟|豆包/);
    expect(field("#fixture-key").type).toBe("password");
    expect(field("#provider-model").value).toBe("demo");
    await back();
    vi.mocked(invoke).mockRejectedValueOnce("切换失败");
    await click('[aria-label="使用本机测试"]');
    expect(field('[aria-label="使用方舟 Agent Plan"]').checked).toBe(true);
    expect(field('[aria-label="使用本机测试"]').checked).toBe(false);
    expect(container.textContent).toContain("切换失败");
    expect(invoke).toHaveBeenLastCalledWith("save_agent_plan", { change: { action: "select", provider: "fixture" } });
  });
  it("只显示目录中的型号和必要字段", async () => {
    await openProvider(plan.name);
    const select = container.querySelector("select")!;
    expect(Array.from(select.options).map((o) => o.value)).toEqual([plan.model, "deepseek-v4-1-flash-261017", "glm-5-3-flash-260828"]);
    expect(container.querySelector('[aria-label="自定义模型 ID"]')).toBeNull();
    expect(container.textContent).not.toMatch(/自定义|查看已保存的密钥|根据转写|doubao-seed|保存后仍/);
    await act(async () => {
      select.value = "glm-5-3-flash-260828";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await submit();
    expect(invoke).toHaveBeenLastCalledWith("save_agent_plan", { change: { action: "save", provider: plan.id, model: "glm-5-3-flash-260828", keys: {} } });
  });
});
