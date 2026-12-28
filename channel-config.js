import fsp from "node:fs/promises";
import path from "node:path";
import { Type } from "@google/genai";

export const DEFAULT_CHANNEL_CONFIG = {
  summaryLines: "1〜3行",
  extractTodos: true,
  postToThread: true,
  style: "簡潔で実用的",
};

function sanitizeConfig(raw = {}) {
  const summaryLines =
    typeof raw.summaryLines === "string" && raw.summaryLines.trim()
      ? raw.summaryLines.trim()
      : DEFAULT_CHANNEL_CONFIG.summaryLines;

  const extractTodos =
    typeof raw.extractTodos === "boolean"
      ? raw.extractTodos
      : DEFAULT_CHANNEL_CONFIG.extractTodos;

  const postToThread =
    typeof raw.postToThread === "boolean"
      ? raw.postToThread
      : DEFAULT_CHANNEL_CONFIG.postToThread;

  const style =
    typeof raw.style === "string" && raw.style.trim()
      ? raw.style.trim()
      : DEFAULT_CHANNEL_CONFIG.style;

  return { summaryLines, extractTodos, postToThread, style };
}

export async function loadChannelConfig(
  channelId = "",
  configPath = process.env.CHANNEL_CONFIG_PATH || "./channel-configs.json"
) {
  let base = { ...DEFAULT_CHANNEL_CONFIG };
  let channelOverride = null;

  try {
    const rawText = await fsp.readFile(path.resolve(configPath), "utf8");
    const parsed = JSON.parse(rawText);

    if (parsed?.default && typeof parsed.default === "object") {
      base = sanitizeConfig(parsed.default);
    }

    const key = String(channelId || "").replace(/[^0-9]/g, "");
    if (key && parsed?.channels && typeof parsed.channels === "object") {
      const candidate = parsed.channels[key];
      if (candidate && typeof candidate === "object") {
        channelOverride = candidate;
      }
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      console.warn(`Failed to load channel config (${configPath}):`, err);
    }
  }

  return sanitizeConfig({
    ...base,
    ...(channelOverride || {}),
  });
}

export function buildResponseSchema(channelConfig) {
  const properties = {
    summary: { type: Type.STRING },
    transcript: { type: Type.STRING },
  };
  const required = ["summary", "transcript"];

  if (channelConfig.extractTodos) {
    properties.todos = {
      type: Type.ARRAY,
      items: { type: Type.STRING },
    };
    required.push("todos");
  }

  return {
    type: Type.OBJECT,
    properties,
    required,
  };
}

export function buildPromptRules(channelConfig) {
  const lines = [
    "この音声メモを日本語で文字起こししてください。",
    `1. summary: ${channelConfig.summaryLines}の要約`,
  ];

  let step = 2;
  if (channelConfig.extractTodos) {
    lines.push(
      `${step}. todos: 音声内に言及されたタスクや次のアクション（なければ空配列）`
    );
    step += 1;
  }

  lines.push(
    `${step}. transcript: フィラー（えー・あー）を軽く整え、句読点と段落を補った全文`,
    `文体・方針: ${channelConfig.style}`
  );

  return lines.join("\n");
}
