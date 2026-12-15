import { convertFileSrc } from "@tauri-apps/api/core";
import type { LocalFrameDto } from "../lib/bridge";

export function nearestFrame(frames: LocalFrameDto[], position: number) {
  return frames.reduce((best, frame, index) =>
    Math.abs(frame.timestampMs - position) < Math.abs(frames[best].timestampMs - position) ? index : best, 0);
}

/** Show only an actual saved image. Always label its own time when jumping
 * from speech between two frames. */
export function FramePreview({ frames, position, seek, compact = false }: {
  frames: LocalFrameDto[]; position: number; seek: (ms: number) => void; compact?: boolean;
}) {
  const index = nearestFrame(frames, position);
  const frame = frames[index];
  if (!frame) return <div className="p-8 text-center text-white/70">暂无关键截图</div>;
  const ms = frame.frameTimeMs;
  const time = [Math.floor(ms / 60000), Math.floor(ms / 1000) % 60].map(n => String(n).padStart(2, "0")).join(":") + "." + String(ms % 1000).padStart(3, "0");
  const style = "rounded-md px-2 py-1 hover:bg-white/10 disabled:opacity-30";
  return <div className={"flex min-h-0 flex-col text-white " + (compact ? "" : "h-full")}>
    <img src={convertFileSrc(frame.path)} alt={frame.reason} draggable={false}
      className={"min-h-0 w-full object-contain " + (compact ? "h-[clamp(220px,32vh,500px)]" : "flex-1")} />
    <div className="flex items-center justify-center gap-3 py-2 text-xs tabular-nums">
      <button type="button" className={style} disabled={!index} onClick={() => seek(frames[index - 1].timestampMs)}>‹ 上一张</button>
      <span aria-live="polite">{index + 1} / {frames.length}　{time}</span>
      <button type="button" className={style} disabled={index + 1 === frames.length} onClick={() => seek(frames[index + 1].timestampMs)}>下一张 ›</button>
    </div>
  </div>;
}
