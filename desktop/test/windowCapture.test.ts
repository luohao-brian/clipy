import { expect, test } from "vitest";
import { isWindowOnlyCapture, windowSourceHint, windowSourceNote } from "../src/lib/windowCapture";

test("the isolated window picker excludes a floating camera on every desktop", () => {
  const picked = { cameraOnly: false, sourceTab: "window", windowCapture: "window" } as const;
  expect(isWindowOnlyCapture(picked)).toBe(true);
  expect(isWindowOnlyCapture({ ...picked, windowCapture: "area" })).toBe(false);
  expect(isWindowOnlyCapture({ ...picked, sourceTab: "display" })).toBe(false);
  expect(isWindowOnlyCapture({ ...picked, cameraOnly: true })).toBe(false);
  expect(windowSourceHint("window")).not.toBe(windowSourceHint("area"));
  expect(windowSourceNote("window")).not.toBe(windowSourceNote("area"));
});
