import { describe, expect, it } from "vitest";
import { uploadPercent } from "../src/components/UploadToClipy";

describe("uploadPercent", () => {
  it("is unknown without the video's size", () => {
    expect(uploadPercent(1000)).toBeNull();
    expect(uploadPercent(1000, 0)).toBeNull();
  });

  it("counts acknowledged bytes and never claims 100 before the link exists", () => {
    expect(uploadPercent(0, 4_000_000)).toBe(0);
    expect(uploadPercent(1_000_000, 4_000_000)).toBe(25);
    expect(uploadPercent(4_000_000, 4_000_000)).toBe(99);
    expect(uploadPercent(9_000_000, 4_000_000)).toBe(99);
  });
});
