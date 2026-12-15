import { open } from "@tauri-apps/plugin-shell";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import {
  cancelLocalRecordingUpload,
  onLocalRecordingUploaded,
  onUploadProgress,
  uploadLocalRecording,
  type LocalCloudCopyDto,
} from "../lib/bridge";
import { LOCAL_EDITION } from "../lib/edition";
import { deviceName } from "../lib/platform";
import { Icon } from "./recorder/ui";

/**
 * Upload to Clipy for one Local recording: one click sends the finished MP4
 * (and its click and pointer data) to the user's Clipy library and gives a
 * share link, while the copy on this computer stays as it is. Shown wherever
 * a Local recording is: the Local library window, the single-recording
 * viewer, the recorder's local panel and the Local library sheet.
 *
 * Rust runs one upload at a time and every listing carries `uploading` and
 * `cloud`, so a second window shows the same state within a poll. The
 * `local-recording-uploaded` event updates every window at once when an
 * upload ends.
 *
 * Not in Clipy Local, which has no cloud.
 */
export type UploadToClipyProps = {
  id: string;
  /** The link from an earlier upload (`cloud.json`), when there is one. */
  cloud?: LocalCloudCopyDto | null;
  /** Rust says this take is uploading right now (any window started it). */
  uploading?: boolean;
  /** Stop sealed the video. Until then the button is disabled. */
  sealed?: boolean;
  /** Size of the MP4, so progress can show a percentage. */
  videoBytes?: number;
  /** `button` for the library and viewer, `link` for the compact rows. */
  variant?: "button" | "link";
  /** Called with the link once an upload finishes (to refresh a list). */
  onUploaded?: (cloud: LocalCloudCopyDto) => void;
};

/** Percentage of the video sent, from the uploader's acknowledged bytes. */
export function uploadPercent(bytesUploaded: number, videoBytes?: number): number | null {
  if (!videoBytes || videoBytes <= 0) return null;
  return Math.max(0, Math.min(99, Math.floor((bytesUploaded / videoBytes) * 100)));
}

export function UploadToClipy(props: UploadToClipyProps) {
  if (LOCAL_EDITION) return null;
  return <UploadToClipyInner {...props} />;
}

function UploadToClipyInner({
  id,
  cloud: cloudFromList,
  uploading: uploadingFromList = false,
  sealed = true,
  videoBytes,
  variant = "button",
  onUploaded,
}: UploadToClipyProps) {
  const t = useTranslations("desktop.cloudUpload");
  const [cloud, setCloud] = useState<LocalCloudCopyDto | null>(cloudFromList ?? null);
  const [started, setStarted] = useState(false);
  const [bytes, setBytes] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // An upload ended (failed or cancelled) while the listing this component
  // was given still said "uploading": trust the end, not the stale listing,
  // until the listing itself stops saying so. A viewer that stopped polling
  // would otherwise stay on a dead Cancel button.
  const [listedUploadEnded, setListedUploadEnded] = useState(false);
  useEffect(() => {
    if (!uploadingFromList) setListedUploadEnded(false);
  }, [uploadingFromList]);

  // A newer listing wins; a link once known is never forgotten here.
  useEffect(() => {
    if (cloudFromList) setCloud(cloudFromList);
  }, [cloudFromList]);
  // Another recording selected in the same window: start clean.
  useEffect(() => {
    setCloud(cloudFromList ?? null);
    setStarted(false);
    setBytes(0);
    setError(null);
    setCopied(false);
    setListedUploadEnded(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const uploading = !cloud && (started || (uploadingFromList && !listedUploadEnded));

  // Only one upload runs at a time, so while this take is uploading every
  // progress event is its own.
  useEffect(() => {
    if (!uploading) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void onUploadProgress((progress) => {
      if (active) setBytes(progress.bytes_uploaded);
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    }).catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, [uploading]);

  // An upload started from another window ends here too.
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    void onLocalRecordingUploaded((event) => {
      if (!active || event.id !== id) return;
      if (event.cloud) {
        setCloud(event.cloud);
        setError(null);
      } else if (event.error) {
        setError(event.error);
      }
      setStarted(false);
      setListedUploadEnded(true);
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    }).catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, [id]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const start = async () => {
    setError(null);
    setBytes(0);
    setStarted(true);
    try {
      const result = await uploadLocalRecording(id);
      setCloud(result);
      onUploaded?.(result);
    } catch (err) {
      setError(String(err));
    } finally {
      // The end of the upload itself arrives as `local-recording-uploaded`
      // (sent only by the call that ran it), which also clears a stale
      // listing. A refused second click must not hide the upload running.
      setStarted(false);
    }
  };
  const cancel = () => void cancelLocalRecordingUpload(id).catch((err) => setError(String(err)));
  const copy = async () => {
    if (!cloud) return;
    try {
      await writeText(cloud.url);
      setCopied(true);
    } catch (err) {
      setError(String(err));
    }
  };
  const openLink = () => {
    if (cloud) void open(cloud.url).catch((err) => setError(String(err)));
  };

  const percent = uploadPercent(bytes, videoBytes);
  const progressLabel = percent === null ? t("uploadingIndeterminate") : t("uploading", { percent });
  const errorLine = error && (
    <p role="alert" className="text-[12px] leading-snug text-flash-600">
      {error}
    </p>
  );
  const status = (
    <span role="status" className="sr-only">
      {cloud ? (copied ? t("copied") : t("uploaded")) : uploading ? progressLabel : ""}
    </span>
  );

  if (variant === "link") {
    return (
      <>
        {status}
        {cloud ? (
          <>
            <button type="button" className="font-semibold text-flash-600" onClick={() => void copy()}>
              {copied ? t("copied") : t("copyLink")}
            </button>
            <button type="button" className="text-flash-600" onClick={openLink}>
              {t("openShort")}
            </button>
          </>
        ) : uploading ? (
          <>
            <span className="text-ink-secondary">{progressLabel}</span>
            <button type="button" className="text-ink-secondary" onClick={cancel}>
              {t("cancel")}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="font-semibold text-flash-600 disabled:opacity-40"
            disabled={!sealed}
            title={sealed ? t("hint", { device: deviceName }) : t("notSealed")}
            onClick={() => void start()}
          >
            {t("upload")}
          </button>
        )}
        {error && (
          <span role="alert" className="basis-full text-flash-600">
            {error}
          </span>
        )}
      </>
    );
  }

  return (
    <div className="space-y-2">
      {status}
      {cloud ? (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void copy()}
            className="inline-flex items-center gap-1.5 rounded-full bg-flash-500 px-4 py-2 text-[13px] font-semibold text-white hover:bg-flash-600"
          >
            <Icon name={copied ? "check" : "link"} size={15} />
            {copied ? t("copied") : t("copyLink")}
          </button>
          <button
            type="button"
            onClick={openLink}
            className="inline-flex items-center gap-1.5 rounded-full bg-row px-4 py-2 text-[13px] font-semibold hover:bg-row-hover"
          >
            {t("open")}
            <Icon name="external" size={14} className="text-ink-muted" />
          </button>
        </div>
      ) : uploading ? (
        <div className="flex min-w-[240px] items-center gap-3">
          <div
            className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-row"
            role="progressbar"
            aria-label={t("upload")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent ?? undefined}
          >
            <div
              className={`h-full rounded-full bg-flash-500 transition-[width] duration-300 ${percent === null ? "w-1/3 animate-pulse" : ""}`}
              style={percent === null ? undefined : { width: `${Math.max(4, percent)}%` }}
            />
          </div>
          <span className="shrink-0 text-[12px] tabular-nums text-ink-secondary">{progressLabel}</span>
          <button
            type="button"
            onClick={cancel}
            className="shrink-0 rounded-full px-3 py-1 text-[12px] font-semibold text-ink-secondary hover:bg-row"
          >
            {t("cancel")}
          </button>
        </div>
      ) : (
        <button
          type="button"
          disabled={!sealed}
          title={sealed ? undefined : t("notSealed")}
          onClick={() => void start()}
          className="inline-flex items-center gap-1.5 rounded-full bg-flash-500 px-4 py-2 text-[13px] font-semibold text-white hover:bg-flash-600 disabled:opacity-40"
        >
          <Icon name="cloudUpload" size={16} />
          {t("upload")}
        </button>
      )}
      {errorLine}
    </div>
  );
}
