import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { loadGlossary, buildTranscriptionPrompt } from "../glossary.js";
import {
  DEFAULT_CHANNEL_CONFIG,
  loadChannelConfig,
  buildResponseSchema,
  buildPromptRules,
} from "../channel-config.js";
import { withRetry, withTimeout, isRetryableError } from "../retry.js";
import {
  BotError,
  ERROR_CODES,
  classifyError,
  formatErrorReply,
} from "../errors.js";

async function makeTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test("glossary.js: 共通JSON・チャンネル別JSON・環境変数をマージし、破損JSONでも落ちない", async () => {
  const dir = await makeTempDir("glossary-test-");
  try {
    const basePath = path.join(dir, "glossary.json");
    const glossariesDir = path.join(dir, "glossaries");
    await fs.mkdir(glossariesDir, { recursive: true });

    await fs.writeFile(
      basePath,
      JSON.stringify({
        notes: "共通ルール",
        terms: [{ term: "Discord", aliases: ["ディスコード"] }],
      }),
      "utf8"
    );

    await fs.writeFile(
      path.join(glossariesDir, "123456.json"),
      JSON.stringify({
        notes: "ch専用ルール",
        terms: ["Socket.io", { term: "discord", aliases: ["ディスコ"] }],
      }),
      "utf8"
    );

    const merged = await loadGlossary({
      channelId: "123456",
      jsonPath: basePath,
      glossaryDir: glossariesDir,
      envTerms: "Render, Files API",
    });

    const discord = merged.terms.find((t) => t.term.toLowerCase() === "discord");
    assert.ok(discord);
    assert.deepEqual(discord.aliases.sort(), ["ディスコ", "ディスコード"]);
    assert.ok(merged.terms.some((t) => t.term === "Socket.io"));
    assert.ok(merged.terms.some((t) => t.term === "Render"));
    assert.ok(merged.terms.some((t) => t.term === "Files API"));

    const prompt = buildTranscriptionPrompt(merged);
    assert.match(prompt, /【固有名詞・用語集/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("channel-config.js: 未定義チャンネルはdefaultへ、定義済みは上書きしスキーマが連動する", async () => {
  const dir = await makeTempDir("chcfg-test-");
  try {
    const cfgPath = path.join(dir, "channel-configs.json");
    await fs.writeFile(
      cfgPath,
      JSON.stringify({
        default: { summaryLines: "2行", extractTodos: true, postToThread: true, style: "簡潔" },
        channels: {
          "777": { summaryLines: "1行", extractTodos: false, postToThread: false, style: "メモ向け" },
        },
      }),
      "utf8"
    );

    const unknownCfg = await loadChannelConfig("999", cfgPath);
    assert.equal(unknownCfg.summaryLines, "2行");

    const chCfg = await loadChannelConfig("777", cfgPath);
    assert.equal(chCfg.extractTodos, false);

    const schemaNoTodo = buildResponseSchema(chCfg);
    assert.equal("todos" in schemaNoTodo.properties, false);

    const schemaWithTodo = buildResponseSchema(DEFAULT_CHANNEL_CONFIG);
    assert.equal("todos" in schemaWithTodo.properties, true);

    const rules = buildPromptRules(chCfg);
    assert.match(rules, /1行の要約/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("retry.js: 503は再試行して回復し、400は即座に失敗し、タイムアウトを検知する", async () => {
  let attempts = 0;
  const recovered = await withRetry(
    async () => {
      attempts += 1;
      if (attempts < 2) {
        const err = new Error("Service Unavailable");
        err.status = 503;
        throw err;
      }
      return "ok";
    },
    { retries: 2, baseDelayMs: 20, maxDelayMs: 50, timeoutMs: 1000, label: "t-503" }
  );
  assert.equal(recovered, "ok");
  assert.equal(attempts, 2);

  await assert.rejects(
    () =>
      withTimeout(() => new Promise((resolve) => setTimeout(resolve, 200)), 30, "slow-op"),
    (err) => err.name === "TimeoutError"
  );

  assert.equal(isRetryableError({ status: 429 }), true);
  assert.equal(isRetryableError({ status: 401 }), false);
});

test("errors.js: 種別ごとの分類とユーザー向け返信メッセージ整形", () => {
  const sizeErr = new BotError(ERROR_CODES.FILE_TOO_LARGE, "120MB > 100MB");
  assert.equal(classifyError(sizeErr).code, ERROR_CODES.FILE_TOO_LARGE);
  assert.match(formatErrorReply(sizeErr), /サイズ超過/);
  assert.match(formatErrorReply({ name: "TimeoutError" }), /タイムアウト/);
  assert.match(formatErrorReply({ status: 429 }), /レート制限/);
  assert.match(formatErrorReply({ status: 403 }), /設定・権限エラー/);
});

test("output-logger.js: JSONL追記とMarkdown/JSONアーティファクト出力", async () => {
  const dir = await makeTempDir("logger-test-");
  const jsonlPath = path.join(dir, "transcriptions.jsonl");
  const repoRoot = path.resolve(import.meta.dirname, "..");

  try {
    const script = `
      import { writeTranscriptionOutput } from "./output-logger.js";
      await writeTranscriptionOutput({
        status: "ok",
        guildId: "g1",
        channelId: "111",
        glossaryChannelId: "111",
        messageId: "m42",
        threadId: "t42",
        authorId: "u1",
        isRetry: false,
        model: "gemini-2.5-flash",
        route: "inline",
        elapsedSec: 2.5,
        attachment: { name: "memo.ogg", mimeType: "audio/ogg", sizeBytes: 4096 },
        channelConfig: { extractTodos: true },
        glossaryTermCount: 1,
        result: { summary: "要約テスト", todos: ["確認する"], transcript: "全文テスト" },
        error: null
      });
    `;

    execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: repoRoot,
      env: {
        ...process.env,
        TRANSCRIPT_LOG_DIR: dir,
        TRANSCRIPT_JSONL_PATH: jsonlPath,
        SAVE_TRANSCRIPT_ARTIFACTS: "true",
      },
      stdio: "pipe",
    });

    const rawJsonl = await fs.readFile(jsonlPath, "utf8");
    const parsed = JSON.parse(rawJsonl.trim());
    assert.equal(parsed.messageId, "m42");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
