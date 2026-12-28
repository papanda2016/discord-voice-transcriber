import fsp from "node:fs/promises";
import path from "node:path";

const DEFAULT_LOG_DIR = process.env.TRANSCRIPT_LOG_DIR || "./logs";
const DEFAULT_JSONL_PATH =
  process.env.TRANSCRIPT_JSONL_PATH || path.join(DEFAULT_LOG_DIR, "transcriptions.jsonl");
const SAVE_ARTIFACTS = process.env.SAVE_TRANSCRIPT_ARTIFACTS === "true";

function sanitizeSegment(value, fallback = "unknown") {
  const cleaned = String(value ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
  return cleaned || fallback;
}

function buildMarkdownArtifact(record) {
  const lines = [
    `# 音声メモ文字起こし`,
    ``,
    `- timestamp: ${record.timestamp}`,
    `- guildId: ${record.guildId ?? "DM"}`,
    `- channelId: ${record.channelId}`,
    `- glossaryChannelId: ${record.glossaryChannelId}`,
    `- messageId: ${record.messageId}`,
    `- isRetry: ${record.isRetry}`,
    `- status: ${record.status}`,
    `- model: ${record.model}`,
    `- route: ${record.route}`,
    `- elapsedSec: ${record.elapsedSec}`,
    `- attachmentName: ${record.attachment.name ?? ""}`,
    `- attachmentSizeBytes: ${record.attachment.sizeBytes ?? 0}`,
  ];

  if (record.error) {
    lines.push(`- errorCode: ${record.error.code}`, `- errorMessage: ${record.error.message}`);
  }

  lines.push(``, `## 要約`, ``, record.result?.summary || "");

  if (Array.isArray(record.result?.todos) && record.result.todos.length > 0) {
    lines.push(``, `## TODO`, ``, ...record.result.todos.map((t) => `- ${t}`));
  }

  lines.push(``, `## 全文`, ``, record.result?.transcript || "");
  return `${lines.join("\n")}\n`;
}

export async function writeTranscriptionOutput(record) {
  const normalized = {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    ...record,
  };

  try {
    await fsp.mkdir(path.dirname(path.resolve(DEFAULT_JSONL_PATH)), { recursive: true });
    await fsp.appendFile(
      path.resolve(DEFAULT_JSONL_PATH),
      `${JSON.stringify(normalized)}\n`,
      "utf8"
    );
  } catch (err) {
    console.warn("[output-logger] Failed to append JSONL log:", err);
  }

  if (!SAVE_ARTIFACTS) return normalized;

  try {
    const day = normalized.timestamp.slice(0, 10);
    const ch = sanitizeSegment(normalized.glossaryChannelId || normalized.channelId);
    const msgId = sanitizeSegment(normalized.messageId);
    const retryTag = normalized.isRetry ? "-retry" : "";
    const artifactDir = path.join(path.resolve(DEFAULT_LOG_DIR), "artifacts", day, ch);

    await fsp.mkdir(artifactDir, { recursive: true });

    const baseName = `${msgId}${retryTag}`;
    await Promise.all([
      fsp.writeFile(
        path.join(artifactDir, `${baseName}.json`),
        `${JSON.stringify(normalized, null, 2)}\n`,
        "utf8"
      ),
      fsp.writeFile(
        path.join(artifactDir, `${baseName}.md`),
        buildMarkdownArtifact(normalized),
        "utf8"
      ),
    ]);
  } catch (err) {
    console.warn("[output-logger] Failed to write artifact files:", err);
  }

  return normalized;
}
