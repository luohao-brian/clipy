import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import {
  getMeetingSettings,
  setMeetingSettings,
  type MeetingSettingsDto,
} from "../../lib/bridge";
import { SettingRow, Switch } from "./ui";

/** The chosen Ark backend transcribes the microphone and system audio as separate tracks. */
export function MeetingSettings() {
  const t = useTranslations("desktop.settings.meetings");
  const [settings, setSettings] = useState<MeetingSettingsDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const refresh = useCallback(() => {
    getMeetingSettings()
      .then(setSettings)
      .catch(() => setSettings(null));
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  if (!settings?.supported) return null;

  const save = async (enabled: boolean, offerOnCall: boolean) => {
    setSaving(true);
    setError(null);
    try {
      setSettings(await setMeetingSettings(enabled, offerOnCall));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <SettingRow
        title={t("enable.title")}
        trailing={
          <Switch
            checked={settings.enabled}
            busy={saving}
            onChange={(v) => void save(v, settings.offerOnCall)}
            label={t("enable.title")}
          />
        }
      />
      <SettingRow
        title={t("offer.title")}
        disabled={!settings.enabled}
        trailing={
          <Switch
            checked={settings.enabled && settings.offerOnCall}
            disabled={!settings.enabled}
            busy={saving}
            onChange={(v) => void save(settings.enabled, v)}
            label={t("offer.title")}
          />
        }
      />
      {settings.enabled && (!settings.transcriptionModel || !settings.notesWriter) && (
        <p role="status" className="px-5 py-2 text-[12px] text-flash-600">
          {!settings.transcriptionModel ? t("noTranscriber") : settings.notesWriterProblem}
        </p>
      )}
      {error && <p className="px-5 py-2 text-[12px] text-flash-600">{error}</p>}
    </>
  );
}
