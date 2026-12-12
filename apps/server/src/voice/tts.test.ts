import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { after, test } from "node:test";
import type { PgBoss } from "pg-boss";
import { createApp } from "../app.js";
import { pool } from "../db/client.js";
import { createGptSovitsTts, TtsInvalidResponseError, TtsUnavailableError, type TtsProvider } from "./tts.js";

after(() => pool.end());

// 44-byte WAV header + 50 ms of 16 kHz mono silence: enough for the provider's RIFF check.
const silentWav = (() => {
  const data = Buffer.alloc(1600);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
})();

const toArrayBuffer = (buffer: Buffer) =>
  buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;

async function withMockService(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  run: (baseUrl: string) => Promise<void>,
) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

const readBody = async (request: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
};

test("synthesis sends the documented api_v2 payload and returns the WAV segment", async () => {
  let received: Record<string, unknown> = {};
  await withMockService(
    async (request, response) => {
      received = await readBody(request);
      response.writeHead(200, { "content-type": "audio/wav" });
      response.end(silentWav);
    },
    async (baseUrl) => {
      const tts = createGptSovitsTts({
        baseUrl,
        refAudioPath: "D:/voices/mote_ref.wav",
        promptText: "这是参考音频的逐字文本。",
      });
      assert.equal(tts.available, true);
      const segment = await tts.synthesize({
        text: "你好。",
        textLang: "zh",
        promptLang: "zh",
        speedFactor: 1,
      });
      assert.equal(segment.contentType, "audio/wav");
      assert.equal(Buffer.from(segment.audio).equals(silentWav), true);
    },
  );

  assert.equal(received.text, "你好。");
  assert.equal(received.text_lang, "zh");
  assert.equal(received.prompt_lang, "zh");
  // Our own splitter decides sentence boundaries; the service must not split again.
  assert.equal(received.text_split_method, "cut0");
  assert.equal(received.media_type, "wav");
  assert.equal(received.streaming_mode, false);
  assert.equal(received.ref_audio_path, "D:/voices/mote_ref.wav");
  assert.equal(received.prompt_text, "这是参考音频的逐字文本。");
});

test("an upstream error never echoes the reference path to the caller", async () => {
  await withMockService(
    (_request, response) => {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ message: "ref_audio_path D:/voices/mote_ref.wav not found" }));
    },
    async (baseUrl) => {
      const tts = createGptSovitsTts({
        baseUrl,
        refAudioPath: "D:/voices/mote_ref.wav",
        promptText: "x",
      });
      await assert.rejects(
        tts.synthesize({ text: "你好。", textLang: "zh", promptLang: "zh", speedFactor: 1 }),
        (error: Error) => {
          assert.ok(error instanceof TtsUnavailableError);
          assert.match(error.message, /400/);
          assert.doesNotMatch(error.message, /mote_ref/);
          return true;
        },
      );
    },
  );
});

test("a non-WAV payload is rejected instead of queued as audio", async () => {
  await withMockService(
    (_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ detail: "boom" }));
    },
    async (baseUrl) => {
      const tts = createGptSovitsTts({ baseUrl, refAudioPath: "ref.wav", promptText: "x" });
      await assert.rejects(
        tts.synthesize({ text: "你好。", textLang: "zh", promptLang: "zh", speedFactor: 1 }),
        TtsInvalidResponseError,
      );
    },
  );
});

test("without a reference voice the provider stays unavailable and sends nothing", async () => {
  const tts = createGptSovitsTts({
    baseUrl: "http://127.0.0.1:1",
    refAudioPath: "  ",
    promptText: "",
    fetchImpl: (() => {
      throw new Error("must not reach the network when unavailable");
    }) as unknown as typeof fetch,
  });
  assert.equal(tts.available, false);
  await assert.rejects(
    tts.synthesize({ text: "你好。", textLang: "zh", promptLang: "zh", speedFactor: 1 }),
    TtsUnavailableError,
  );
});

const boss = { getQueue: async () => null, findJobs: async () => [] } as unknown as PgBoss;
const request = (app: ReturnType<typeof createApp>, body: unknown) =>
  app.request("/api/tts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

test("POST /api/tts returns playable bytes, 503 when unconfigured, 502 when the service fails", async () => {
  const app = (tts?: TtsProvider) =>
    createApp({
      boss,
      devMode: false,
      devToken: undefined,
      apiToken: undefined,
      ...(tts ? { tts } : {}),
    });

  const working = app({
    available: true,
    synthesize: async () => ({ audio: toArrayBuffer(silentWav), contentType: "audio/wav" }),
  });
  const ok = await request(working, { text: "你好。" });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "audio/wav");
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.equal((await ok.arrayBuffer()).byteLength, silentWav.byteLength);

  const unconfigured = await request(app(), { text: "你好。" });
  assert.equal(unconfigured.status, 503);
  assert.deepEqual(await unconfigured.json(), { error: "Voice output is not configured." });

  const failing = app({
    available: true,
    synthesize: async () => {
      throw new TtsUnavailableError("The voice inference service is unreachable.");
    },
  });
  const failed = await request(failing, { text: "你好。" });
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { error: "Voice synthesis failed." });

  // Bounds are enforced by the shared contract before the provider is called.
  assert.equal((await request(app(), { text: "   " })).status, 400);
  assert.equal((await request(app(), { text: "x".repeat(501) })).status, 400);
});
