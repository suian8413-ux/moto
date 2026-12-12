import type { TtsRequest } from "@mote/contracts";

/**
 * Voice output provider (DEVELOPMENT §2/§6.3).
 *
 * GPT-SoVITS runs as an external Python inference service (`services/voice-inference`,
 * `D:\GPT-SoVITS`); this module is the only place the product API talks to it. One call
 * produces one complete, independently playable WAV segment per sentence — the browser
 * queue decodes and schedules it, so no partial-stream stitching is assumed.
 */
export type TtsAudioSegment = { audio: ArrayBuffer; contentType: string };

export type TtsProvider = {
  /** False when the reference voice is not configured; the route answers 503 instead of 500. */
  readonly available: boolean;
  synthesize(request: TtsRequest): Promise<TtsAudioSegment>;
};

/** The inference service is unreachable, not configured, or rejected the request. */
export class TtsUnavailableError extends Error {}
/** The service answered, but not with a playable WAV segment. */
export class TtsInvalidResponseError extends Error {}

export type GptSovitsTtsOptions = {
  baseUrl: string;
  /** Absolute path on the inference machine; api_v2 rejects an empty value with 400. */
  refAudioPath: string;
  promptText: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

export function createGptSovitsTts({
  baseUrl,
  refAudioPath,
  promptText,
  timeoutMs = 30_000,
  fetchImpl = fetch,
}: GptSovitsTtsOptions): TtsProvider {
  const endpoint = `${baseUrl.trim().replace(/\/+$/, "")}/tts`;
  const available = Boolean(baseUrl.trim() && refAudioPath.trim());

  return {
    available,
    async synthesize(request) {
      if (!available) throw new TtsUnavailableError("Voice output is not configured.");

      let response: Response;
      try {
        response = await fetchImpl(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            text: request.text,
            text_lang: request.textLang,
            prompt_lang: request.promptLang,
            ref_audio_path: refAudioPath,
            prompt_text: promptText,
            speed_factor: request.speedFactor,
            // cut0 disables the service's own sentence splitting; the caller has already
            // split by natural sentence boundaries.
            text_split_method: "cut0",
            batch_size: 1,
            media_type: "wav",
            streaming_mode: false,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        // Do not surface the internal endpoint or the reference path to the browser.
        throw new TtsUnavailableError("The voice inference service is unreachable.");
      }

      if (!response.ok) {
        // The upstream body can echo the reference audio path; never forward it.
        await response.body?.cancel().catch(() => {});
        throw new TtsUnavailableError(`The voice inference service returned HTTP ${response.status}.`);
      }

      const audio = await response.arrayBuffer();
      if (audio.byteLength < 44)
        throw new TtsInvalidResponseError("The voice service returned an empty segment.");
      const header = new Uint8Array(audio, 0, 4);
      const isRiff = header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46;
      if (!isRiff) throw new TtsInvalidResponseError("The voice service returned a non-WAV payload.");
      return { audio, contentType: "audio/wav" };
    },
  };
}

/**
 * Wiring from `.env`. `MOTE_TTS_REF_AUDIO` / `MOTE_TTS_PROMPT_TEXT` are the cloned voice's
 * reference clip and its exact transcript; without them the provider stays unavailable
 * rather than failing at request time with an unexplained 400.
 */
export function ttsProviderFromEnv(env: NodeJS.ProcessEnv = process.env): TtsProvider {
  return createGptSovitsTts({
    baseUrl: env.MOTE_TTS_BASE_URL ?? "http://127.0.0.1:9880",
    refAudioPath: env.MOTE_TTS_REF_AUDIO ?? "",
    promptText: env.MOTE_TTS_PROMPT_TEXT ?? "",
  });
}
