// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { StorageSetting } from "../src/edition-local/StorageSetting";
import { FramePreview, nearestFrame } from "../src/components/FramePreview";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), convertFileSrc: (s: string) => s }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe("本地轻量录制", () => {
  it("loads the app preference, confirms the save and preserves the old mode on failure", async () => {
    const el = document.createElement("div");
    const root = createRoot(el);
    vi.mocked(invoke).mockResolvedValueOnce("light").mockResolvedValueOnce(null).mockRejectedValueOnce(Error("disk"));
    await act(async () => root.render(createElement(StorageSetting)));
    const select = el.querySelector("select")!;
    expect(select.value).toBe("light");
    expect(el.textContent).toContain("删除原始 MP4");
    for (const mode of ["full", "light"]) {
      await act(async () => { select.value = mode; select.dispatchEvent(new Event("change", { bubbles: true })); });
      expect(invoke).toHaveBeenLastCalledWith("set_recording_storage", { mode });
      expect(select.value).toBe("full");
    }
    expect(el.textContent).toContain("保存失败");
    await act(async () => root.unmount());
  });

  it("navigates actual screenshots without a player and labels their own time", async () => {
    const el = document.createElement("div");
    const root = createRoot(el);
    const frames = [1100, 1720, 3400].map(ms => ({ timestampMs: ms, frameTimeMs: ms+2, reason: "图", path: ms+".jpg" }));
    expect(nearestFrame(frames, 0)).toBe(0);
    expect(nearestFrame(frames, 1760)).toBe(1);
    expect(nearestFrame(frames, 3550)).toBe(2);
    const seek = vi.fn();
    await act(async () => root.render(createElement(FramePreview,{frames,position:1800,seek})));
    expect(el.querySelector("img")?.getAttribute("src")).toBe("1720.jpg");
    expect(el.textContent).toContain("00:01.722");
    for (const button of el.querySelectorAll("button")) button.click();
    expect(seek.mock.calls).toEqual([[1100],[3400]]);
    await act(async () => root.unmount());
  });
});
