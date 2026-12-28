import "dotenv/config";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  Partials,
} from "discord.js";
import { GoogleGenAI, Type } from "@google/genai";
import { startHealthServer } from "./health.js";
import { loadGlossary, buildTranscriptionPrompt } from "./glossary.js";
import {
  loadChannelConfig,
  buildResponseSchema,
  buildPromptRules,
} from "./channel-config.js";
import { withRetry } from "./retry.js";
import { BotError, ERROR_CODES, classifyError, formatErrorReply } from "./errors.js";
import { writeTranscriptionOutput } from "./output-logger.js";

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Message, Partials.Reaction],
});

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

const MODEL_NAME = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const AUDIO_EXTENSIONS = [".ogg", ".mp3", ".m4a", ".wav", ".webm", ".flac"];
const INLINE_LIMIT_BYTES = 20 * 1024 * 1024;
const MAX_AUDIO_BYTES = Number(process.env.MAX_AUDIO_BYTES) || 100 * 1024 * 1024;
const CACHE_TTL_MS = 60_000;

const EMOJI = {
  PROCESSING: "⏳",
  DONE: "✅",
  ERROR: "❌",
};
const RETRY_EMOJI = "🔁";

const processingIds = new Set();
const glossaryCache = new Map();
const channelConfigCache = new Map();

function resolveGlossaryChannelId(message) {
  if (message.channel?.isThread?.() && message.channel.parentId) {
    return message.channel.parentId;
  }
  return message.channelId;
}

async function getChannelConfigCached(channelId) {
  const key = channelId || "default";
  const now = Date.now();
  const cached = channelConfigCache.get(key);
  if (cached && cached.expiresAt > now && cached.config) {
    return cached.config;
  }
  const config = await loadChannelConfig(key);
  channelConfigCache.set(key, { expiresAt: now + CACHE_TTL_MS, config });
  return config;
}

async function getGlossaryCached(channelId) {
  const key = channelId || "default";
  const now = Date.now();
  const cached = glossaryCache.get(key);
  if (cached && cached.expiresAt > now && cached.glossary) {
    return cached.glossary;
  }
  const glossary = await loadGlossary({ channelId: key });
  glossaryCache.set(key, { expiresAt: now + CACHE_TTL_MS, glossary });
  return glossary;
}

function buildSystemInstruction(channelConfig, glossary) {
  const rules = buildPromptRules(channelConfig);
  const glossaryPrompt = buildTranscriptionPrompt(glossary);
  const glossaryExtra = glossaryPrompt.replace(
    /^この音声メモを日本語で文字起こししてください。[\s\S]*?(?=\n\n【|$)/,
    ""
  );
  return [rules, glossaryExtra].filter(Boolean).join("\n\n");
}

function isAudioAttachment(attachment) {
  if (attachment.contentType?.startsWith("audio/")) return true;
  const name = attachment.name?.toLowerCase() ?? "";
  return AUDIO_EXTENSIONS.some((ext) => name.endsWith(ext));
}

function splitForDiscord(text, limit = 1900) {
  if (!text) return [];
  const chunks = [];
  for (let i = 0; i < text.length; i += limit) {
    chunks.push(text.slice(i, i + limit));
  }
  return chunks;
}

function parseTranscriptionResult(rawText, { extractTodos = true } = {}) {
  try {
    const parsed = JSON.parse(rawText);
    return {
      summary: String(parsed.summary || "").trim() || "要約なし",
      todos:
        extractTodos && Array.isArray(parsed.todos)
          ? parsed.todos.map((t) => String(t).trim()).filter(Boolean)
          : [],
      transcript: String(parsed.transcript || "").trim() || rawText.trim(),
    };
  } catch {
    return {
      summary: rawText.trim().slice(0, 200) || "要約を取得できませんでした。",
      todos: [],
      transcript: rawText.trim() || "文字起こし結果が空でした。",
    };
  }
}

async function safeReact(message, emoji) {
  try {
    await message.react(emoji);
  } catch (err) {
    console.warn(`Failed to react with ${emoji}:`, err);
  }
}

async function clearOwnReaction(message, emoji) {
  if (!client.user) return;
  try {
    const reaction = message.reactions.cache.get(emoji);
    if (reaction) {
      await reaction.users.remove(client.user.id);
    }
  } catch (err) {
    console.warn(`Failed to remove reaction ${emoji}:`, err);
  }
}

async function clearReactionsByEmoji(message, emojis) {
  for (const emoji of emojis) {
    const reaction = message.reactions.cache.get(emoji);
    if (!reaction) continue;
    try {
      await reaction.remove();
    } catch (err) {
      if (client.user) {
        await reaction.users.remove(client.user.id).catch(() => {});
      }
      console.warn(`Failed to clear reaction ${emoji}:`, err);
    }
  }
}

function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

async function fetchAudioResponse(url) {
  return withRetry(
    async () => {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) {
        throw createHttpError(res.status, `Download failed: ${res.status}`);
      }
      return res;
    },
    {
      retries: 2,
      baseDelayMs: 1000,
      timeoutMs: 35_000,
      label: "discord-audio-download",
    }
  );
}

async function downloadToTempFile(url, ext) {
  const res = await fetchAudioResponse(url);
  if (!res.body) {
    throw new Error("Download response has no body.");
  }
  const safeExt = AUDIO_EXTENSIONS.includes(ext) ? ext : ".bin";
  const tempPath = path.join(
    os.tmpdir(),
    `discord-voice-${Date.now()}-${Math.random().toString(36).slice(2)}${safeExt}`
  );
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tempPath));
  return tempPath;
}

async function requestTranscription(contents, systemInstruction, channelConfig) {
  return withRetry(
    async () => {
      const response = await ai.models.generateContent({
        model: MODEL_NAME,
        contents,
        config: {
          responseMimeType: "application/json",
          responseSchema: buildResponseSchema(channelConfig),
          systemInstruction,
        },
      });
      const rawText = response.text?.trim() || "";
      return parseTranscriptionResult(rawText, channelConfig);
    },
    {
      retries: 2,
      baseDelayMs: 1500,
      timeoutMs: 120_000,
      label: "gemini-generate-content",
    }
  );
}

async function transcribeWithFilesApi(tempPath, mimeType, systemInstruction, channelConfig) {
  let uploaded = await withRetry(
    () =>
      ai.files.upload({
        file: tempPath,
        config: { mimeType },
      }),
    {
      retries: 2,
      baseDelayMs: 1500,
      timeoutMs: 180_000,
      label: "gemini-files-upload",
    }
  );

  try {
    let attempts = 0;
    while (uploaded.state === "PROCESSING" && attempts < 30) {
      await new Promise((r) => setTimeout(r, 2000));
      uploaded = await withRetry(
        () => ai.files.get({ name: uploaded.name }),
        {
          retries: 2,
          baseDelayMs: 1000,
          timeoutMs: 20_000,
          label: "gemini-files-get",
        }
      );
      attempts += 1;
    }

    if (uploaded.state === "FAILED") {
      throw new Error("Files API processing failed.");
    }

    return await requestTranscription(
      [uploaded, "この音声メモを文字起こししてください。"],
      systemInstruction,
      channelConfig
    );
  } finally {
    if (uploaded?.name) {
      await ai.files.delete({ name: uploaded.name }).catch((err) => {
        console.warn("Failed to delete uploaded file:", err);
      });
    }
  }
}

async function transcribeInline(url, mimeType, systemInstruction, channelConfig) {
  const res = await fetchAudioResponse(url);
  const base64Audio = Buffer.from(await res.arrayBuffer()).toString("base64");

  return await requestTranscription(
    [
      {
        role: "user",
        parts: [
          { inlineData: { mimeType, data: base64Audio } },
          { text: "この音声メモを文字起こししてください。" },
        ],
      },
    ],
    systemInstruction,
    channelConfig
  );
}

function formatSummaryReply(result, threadCreated, channelConfig, meta = {}) {
  const { elapsedSec = 0, model = MODEL_NAME, route = "inline" } = meta;
  const footer = `-# ⏱️ ${elapsedSec.toFixed(1)}s | 🤖 ${model} | 📥 ${route}`;
  const noteLine = threadCreated
    ? "_全文はスレッドに投稿しました。_"
    : "_この下に全文を続けます。_";

  const bodyLines = [`**要約**\n${result.summary}`];
  if (channelConfig.extractTodos && result.todos.length > 0) {
    bodyLines.push(
      `**TODO**\n${result.todos.map((item) => `- ${item}`).join("\n")}`
    );
  }
  bodyLines.push(noteLine);

  const maxBodyLen = Math.max(200, 1950 - footer.length - 2);
  let body = bodyLines.join("\n\n");
  if (body.length > maxBodyLen) {
    body = `${body.slice(0, maxBodyLen - 1)}…`;
  }

  return `${body}\n\n${footer}`;
}

async function openTranscriptThread(message, audioName) {
  if (!message.channel?.isTextBased() || message.channel.isThread()) {
    return null;
  }
  if (message.hasThread) {
    return message.thread;
  }

  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
  const baseName = (audioName || "音声メモ").replace(/\.[^.]+$/, "");
  const threadName = `文字起こし: ${baseName} (${stamp})`.slice(0, 100);

  try {
    return await message.startThread({
      name: threadName,
      autoArchiveDuration: 1440,
    });
  } catch (err) {
    console.warn("Failed to start thread:", err);
    return null;
  }
}

async function processAudioMessage(message, { isRetry = false } = {}) {
  if (
    process.env.VOICE_CHANNEL_ID &&
    message.channelId !== process.env.VOICE_CHANNEL_ID
  ) {
    return;
  }
  if (processingIds.has(message.id)) return;

  const audio = message.attachments.find(isAudioAttachment);
  if (!audio) return;

  processingIds.add(message.id);

  const startedAt = Date.now();
  const glossaryChannelId = resolveGlossaryChannelId(message);
  const useFilesApi = audio.size > INLINE_LIMIT_BYTES;
  const route = useFilesApi ? "Files API" : "inline";

  let statusMsg = null;
  let tempPath = null;
  let succeeded = false;
  let channelConfig = null;
  let glossary = null;
  let transcriptResult = null;

  try {
    if (isRetry) {
      await clearReactionsByEmoji(message, [EMOJI.DONE, EMOJI.ERROR]);
    }
    await safeReact(message, EMOJI.PROCESSING);

    if (typeof audio.size === "number" && audio.size > MAX_AUDIO_BYTES) {
      const maxMb = Math.round(MAX_AUDIO_BYTES / (1024 * 1024));
      const currentMb = (audio.size / (1024 * 1024)).toFixed(1);
      throw new BotError(
        ERROR_CODES.FILE_TOO_LARGE,
        `音声サイズが上限（${maxMb}MB / 今回 ${currentMb}MB）を超えています。短く切るか圧縮して再送してください。`,
        { retryable: false }
      );
    }

    const initialText = isRetry
      ? useFilesApi
        ? "再実行中：大容量音声をFiles APIへアップロードして文字起こし中..."
        : "再実行中：文字起こし中..."
      : useFilesApi
        ? "大容量音声をFiles APIへアップロードして文字起こし中..."
        : "文字起こし中...";

    statusMsg = await message.reply(initialText);

    channelConfig = await getChannelConfigCached(glossaryChannelId);
    glossary = await getGlossaryCached(glossaryChannelId);
    const systemInstruction = buildSystemInstruction(channelConfig, glossary);
    const mimeType = audio.contentType?.split(";")[0] || "audio/ogg";

    let result;
    if (useFilesApi) {
      const ext = path.extname(audio.name || "").toLowerCase();
      tempPath = await downloadToTempFile(audio.url, ext);
      result = await transcribeWithFilesApi(
        tempPath,
        mimeType,
        systemInstruction,
        channelConfig
      );
    } else {
      result = await transcribeInline(
        audio.url,
        mimeType,
        systemInstruction,
        channelConfig
      );
    }

    transcriptResult = result;

    const thread = channelConfig.postToThread
      ? await openTranscriptThread(message, audio.name)
      : null;

    const elapsedSec = (Date.now() - startedAt) / 1000;
    await statusMsg.edit(
      formatSummaryReply(result, Boolean(thread), channelConfig, {
        elapsedSec,
        model: MODEL_NAME,
        route,
      })
    );

    const transcriptChunks = splitForDiscord(
      `**${isRetry ? "再文字起こし全文" : "全文（文字起こし）"}**\n\n${result.transcript}`,
      1900
    );

    if (thread && thread.type !== ChannelType.GuildForum) {
      for (const chunk of transcriptChunks) {
        await thread.send(chunk);
      }
    } else {
      for (const chunk of transcriptChunks) {
        await message.reply(chunk);
      }
    }

    succeeded = true;

    await writeTranscriptionOutput({
      status: "ok",
      guildId: message.guildId,
      channelId: message.channelId,
      glossaryChannelId,
      messageId: message.id,
      threadId: thread?.id ?? null,
      authorId: message.author.id,
      isRetry,
      model: MODEL_NAME,
      route,
      elapsedSec: Number(elapsedSec.toFixed(1)),
      attachment: {
        name: audio.name ?? null,
        mimeType: audio.contentType ?? null,
        sizeBytes: audio.size ?? 0,
      },
      channelConfig,
      glossaryTermCount: glossary.terms.length,
      result: transcriptResult,
      error: null,
    });
  } catch (err) {
    const elapsedSec = (Date.now() - startedAt) / 1000;
    const classified = classifyError(err);

    console.error("[processAudioMessage]", err);
    const errText = formatErrorReply(classified);
    if (statusMsg) {
      await statusMsg.edit(errText).catch(() => {});
    } else {
      await message.reply(errText).catch(() => {});
    }

    await writeTranscriptionOutput({
      status: "error",
      guildId: message.guildId,
      channelId: message.channelId,
      glossaryChannelId,
      messageId: message.id,
      threadId: null,
      authorId: message.author.id,
      isRetry,
      model: MODEL_NAME,
      route,
      elapsedSec: Number(elapsedSec.toFixed(1)),
      attachment: {
        name: audio.name ?? null,
        mimeType: audio.contentType ?? null,
        sizeBytes: audio.size ?? 0,
      },
      channelConfig: channelConfig ?? null,
      glossaryTermCount: glossary?.terms?.length ?? 0,
      result: transcriptResult,
      error: {
        code: classified.code,
        message: classified.userMessage,
        retryable: classified.retryable,
      },
    });
  } finally {
    processingIds.delete(message.id);
    await clearOwnReaction(message, EMOJI.PROCESSING);
    await safeReact(message, succeeded ? EMOJI.DONE : EMOJI.ERROR);

    if (tempPath) {
      await fsp.unlink(tempPath).catch(() => {});
    }
  }
}

client.once(Events.ClientReady, (readyClient) => {
  console.log(`Logged in as ${readyClient.user.tag}`);
});

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  await processAudioMessage(message, { isRetry: false });
});

client.on(Events.MessageReactionAdd, async (reaction, user) => {
  if (user.bot) return;
  if (reaction.emoji.name !== RETRY_EMOJI) return;

  try {
    if (reaction.partial) await reaction.fetch();
    if (reaction.message.partial) await reaction.message.fetch();
  } catch (err) {
    console.warn("Failed to fetch partial reaction/message:", err);
    return;
  }

  await processAudioMessage(reaction.message, { isRetry: true });
});

const healthServer = startHealthServer(client);

process.on("SIGTERM", () => {
  console.log("Received SIGTERM, shutting down...");
  healthServer.close(() => {
    client.destroy();
    process.exit(0);
  });
});

client.login(process.env.DISCORD_TOKEN);
