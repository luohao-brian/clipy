import { useEffect, useState } from "react";
import { macAppRecordsScreen } from "./bridge";
import { isMacOS } from "./platform";

/**
 * Whether the Mac app records the screen on this Mac: false only on macOS
 * below 13. On macOS 12 ScreenCaptureKit starts and then sends no frame, so
 * the recorder and setup point those Macs at the Chrome extension and the web
 * recorder before Start, instead of letting a take stop after three seconds.
 *
 * The version cannot come from the user agent (WKWebView freezes it at
 * 10_15_7), so Rust answers. Fails open: true until it has answered, off the
 * Mac, and when the call fails, so the note never appears without a reason.
 */
export function useMacAppRecordsScreen(): boolean {
  const [records, setRecords] = useState(true);
  useEffect(() => {
    if (!isMacOS) return;
    let disposed = false;
    let answer: Promise<boolean>;
    try {
      answer = macAppRecordsScreen();
    } catch {
      return;
    }
    void answer
      .then((value) => {
        if (!disposed) setRecords(value !== false);
      })
      .catch(() => {});
    return () => {
      disposed = true;
    };
  }, []);
  return records;
}
