/**
 * Any OpenAI-compatible `/audio/transcriptions` endpoint: OpenAI (`whisper-1`,
 * `gpt-transcribe`, `gpt-4o-transcribe`), Groq (`whisper-large-v3-turbo`,
 * `whisper-large-v3`), or a self-hosted server speaking the same API.
 *
 * Segment timestamps need `response_format=verbose_json` with
 * `timestamp_granularities[]=segment`. For OpenAI's `gpt-transcribe` and
 * GPT-4o transcription models, request `json` without a granularity field
 * and turn each piece's text into one segment trimmed to the speech.
 */
import { z } from "zod";
import { trimToSpeech } from "../chunking.js";
import type { OpenAICompatibleConfig } from "../types.js";
import { joinUrl, ProviderError, requestJson } from "./http.js";
import { languageCode, maxSecForBytes, runInPieces, wholePieceSegment, type AudioInput, type EngineOutput } from "./common.js";

/**
 * OpenAI's text-only transcription models. GPT-4o variants can also have a
 * dated snapshot suffix or a `vendor/` prefix.
 */
export function isTextOnlyModel(model: string): boolean {
  return isGptTranscribeModel(model) || /(?:^|\/)gpt-4o(?:-mini)?-transcribe(?:-|$)/i.test(model.trim());
}

/**
 * OpenAI's GPT-Transcribe models: `gpt-transcribe`, a dated or named variant
 * (`gpt-transcribe-...`), also behind a `vendor/` prefix, in any letter case.
 * Matches `supports_verbose_json` in the desktop's Rust provider
 * (`clipy-local-stt/src/providers/openai.rs`), so both send these models the
 * same request.
 */
export function isGptTranscribeModel(model: string): boolean {
  const trimmed = model.trim();
  const name = trimmed.slice(trimmed.lastIndexOf("/") + 1).toLowerCase();
  return name === "gpt-transcribe" || name.startsWith("gpt-transcribe-");
}

/** OpenAI rejects uploads over 25 MB; stay under it with room for the form. */
export const OPENAI_MAX_UPLOAD_BYTES = 24 * 1024 * 1024;

const VerboseJson = z
  .object({
    text: z.string().optional(),
    language: z.string().nullish(),
    segments: z
      .array(z.object({ start: z.number().finite(), end: z.number().finite(), text: z.string() }).passthrough())
      .nullish(),
  })
  .refine((data) => data.text !== undefined || Array.isArray(data.segments), {
    message: "expected text or segments",
  });

export type { OpenAICompatibleConfig } from "../types.js";

export async function transcribeOpenAICompatible(
  input: AudioInput,
  config: OpenAICompatibleConfig,
  limits: { maxUploadBytes?: number } = {},
): Promise<EngineOutput> {
  const provider = "openai-compatible";
  const maxSec = maxSecForBytes(limits.maxUploadBytes ?? OPENAI_MAX_UPLOAD_BYTES);
  const url = joinUrl(config.baseUrl, "audio/transcriptions");
  const textOnly = isTextOnlyModel(config.model);
  const languageField = isGptTranscribeModel(config.model) ? "languages[]" : "language";
  const { segments, language, gaps } = await runInPieces(input, { maxSec, targetSec: Math.min(600, Math.floor(maxSec * 0.8)) }, async (wav, durSec, silences, noSpeech) => {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "audio.wav");
    form.append("model", config.model);
    if (textOnly) {
      form.append("response_format", "json");
    } else {
      form.append("response_format", "verbose_json");
      form.append("timestamp_granularities[]", "segment");
    }
    if (config.language) form.append(languageField, config.language);
    const headers: Record<string, string> = {};
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
    const raw = await requestJson(provider, url, { method: "POST", headers, body: form }, input.signal);
    const parsed = VerboseJson.safeParse(raw);
    if (!parsed.success) throw new ProviderError(provider, 200, "unexpected answer shape");
    const segs = parsed.data.segments;
    if (segs && segs.length > 0) {
      return { language: languageCode(parsed.data.language), segments: segs.map((s) => ({ start: s.start, end: s.end, text: s.text })) };
    }
    // Text-only models get one segment trimmed to the piece's speech.
    const text = parsed.data.text ?? "";
    if (!textOnly || !text.trim()) {
      return { language: languageCode(parsed.data.language), segments: wholePieceSegment(text, durSec) };
    }
    const pieceSilences = await silences();
    const trimmed = trimToSpeech(pieceSilences, 0, durSec);
    // Look up strict noSpeech only when ordinary silences cover the whole piece.
    const strictSilences = trimmed.endSec > trimmed.startSec ? undefined : await noSpeech();
    return {
      language: languageCode(parsed.data.language),
      segments: wholePieceSegment(text, durSec, pieceSilences, strictSilences),
    };
  });
  return { segments, language: config.language ?? language, engine: `openai-compatible:${config.model}`, gaps };
}
