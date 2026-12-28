import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const DEFAULT_JSONL_PATH =
  process.env.TRANSCRIPT_JSONL_PATH || "./logs/transcriptions.jsonl";

function parseArgs(argv) {
  const opts = {
    file: DEFAULT_JSONL_PATH,
    tz: process.env.REPORT_TZ || "Asia/Tokyo",
    channel: "",
    days: 0,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--file" && argv[i + 1]) opts.file = argv[++i];
    else if (arg === "--tz" && argv[i + 1]) opts.tz = argv[++i];
    else if (arg === "--channel" && argv[i + 1]) opts.channel = argv[++i];
    else if (arg === "--days" && argv[i + 1]) opts.days = Number(argv[++i]) || 0;
    else if (arg === "--json") opts.json = true;
  }

  return opts;
}

function toLocalDateKey(isoString, timeZone) {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return "unknown-date";

  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return formatter.format(date);
}

function createBucket(key) {
  return {
    key,
    totalCount: 0,
    okCount: 0,
    errorCount: 0,
    elapsedSumSec: 0,
    elapsedSamples: 0,
    routes: { inline: 0, "Files API": 0, other: 0 },
    todos: [],
  };
}

function recordToBucket(bucket, rec) {
  bucket.totalCount += 1;
  if (rec.status === "ok") bucket.okCount += 1;
  else if (rec.status === "error") bucket.errorCount += 1;

  const elapsed = Number(rec.elapsedSec);
  if (Number.isFinite(elapsed) && elapsed >= 0) {
    bucket.elapsedSumSec += elapsed;
    bucket.elapsedSamples += 1;
  }

  if (rec.route === "inline") bucket.routes.inline += 1;
  else if (rec.route === "Files API") bucket.routes["Files API"] += 1;
  else bucket.routes.other += 1;

  const todos = rec.result?.todos;
  if (Array.isArray(todos)) {
    for (const rawTodo of todos) {
      const text = String(rawTodo ?? "").trim();
      if (!text) continue;
      bucket.todos.push({
        text,
        dateKey: rec._dateKey,
        channelKey: rec._channelKey,
        messageId: rec.messageId || "",
      });
    }
  }
}

function finalizeBucket(bucket) {
  const avgElapsedSec =
    bucket.elapsedSamples > 0
      ? Number((bucket.elapsedSumSec / bucket.elapsedSamples).toFixed(2))
      : null;

  return {
    key: bucket.key,
    totalCount: bucket.totalCount,
    okCount: bucket.okCount,
    errorCount: bucket.errorCount,
    avgElapsedSec,
    routes: bucket.routes,
    todoCount: bucket.todos.length,
    todos: bucket.todos,
  };
}

function printHumanReport(summary, opts) {
  console.log(`=== Transcriptions Report (${opts.file}) ===`);
  console.log(
    `Timezone: ${opts.tz} | Records: ${summary.totalRecords} (ok: ${summary.okCount}, error: ${summary.errorCount}) | Overall Avg: ${summary.overallAvgElapsedSec ?? "-"}s | Parse Errors: ${summary.parseErrors}`
  );

  console.log("\n--- By Channel ---");
  for (const ch of summary.byChannel) {
    console.log(
      `\n[${ch.key}] 件数:${ch.totalCount} (ok:${ch.okCount}, err:${ch.errorCount}) | 平均:${ch.avgElapsedSec ?? "-"}s | 経路(inline:${ch.routes.inline}, FilesAPI:${ch.routes["Files API"]}) | TODO:${ch.todoCount}`
    );
    if (ch.todos.length === 0) {
      console.log("  (TODOなし)");
    } else {
      for (const t of ch.todos) {
        console.log(`  - [${t.dateKey}] ${t.text}`);
      }
    }
  }

  console.log("\n--- By Date ---");
  for (const d of summary.byDate) {
    console.log(
      `\n[${d.key}] 件数:${d.totalCount} (ok:${d.okCount}, err:${d.errorCount}) | 平均:${d.avgElapsedSec ?? "-"}s | 経路(inline:${d.routes.inline}, FilesAPI:${d.routes["Files API"]}) | TODO:${d.todoCount}`
    );
    if (d.todos.length === 0) {
      console.log("  (TODOなし)");
    } else {
      for (const t of d.todos) {
        console.log(`  - [ch:${t.channelKey}] ${t.text}`);
      }
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const resolvedPath = path.resolve(opts.file);

  if (!fs.existsSync(resolvedPath)) {
    console.error(`Log file not found: ${resolvedPath}`);
    process.exitCode = 1;
    return;
  }

  const cutoffMs = opts.days > 0 ? Date.now() - opts.days * 24 * 60 * 60 * 1000 : 0;
  const byChannelMap = new Map();
  const byDateMap = new Map();

  let totalRecords = 0;
  let okCount = 0;
  let errorCount = 0;
  let parseErrors = 0;
  let overallElapsedSum = 0;
  let overallElapsedSamples = 0;

  const stream = fs.createReadStream(resolvedPath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      parseErrors += 1;
      continue;
    }

    if (cutoffMs > 0 && rec.timestamp) {
      const ts = Date.parse(rec.timestamp);
      if (!Number.isNaN(ts) && ts < cutoffMs) continue;
    }

    const channelKey = String(rec.glossaryChannelId || rec.channelId || "unknown-channel");
    if (opts.channel && channelKey !== opts.channel) continue;

    const dateKey = toLocalDateKey(rec.timestamp || "", opts.tz);
    rec._channelKey = channelKey;
    rec._dateKey = dateKey;

    totalRecords += 1;
    if (rec.status === "ok") okCount += 1;
    else if (rec.status === "error") errorCount += 1;

    const elapsed = Number(rec.elapsedSec);
    if (Number.isFinite(elapsed) && elapsed >= 0) {
      overallElapsedSum += elapsed;
      overallElapsedSamples += 1;
    }

    const chBucket = byChannelMap.get(channelKey) || createBucket(channelKey);
    recordToBucket(chBucket, rec);
    byChannelMap.set(channelKey, chBucket);

    const dBucket = byDateMap.get(dateKey) || createBucket(dateKey);
    recordToBucket(dBucket, rec);
    byDateMap.set(dateKey, dBucket);
  }

  const byChannel = Array.from(byChannelMap.values())
    .map(finalizeBucket)
    .sort((a, b) => b.totalCount - a.totalCount);

  const byDate = Array.from(byDateMap.values())
    .map(finalizeBucket)
    .sort((a, b) => b.key.localeCompare(a.key));

  const summary = {
    totalRecords,
    okCount,
    errorCount,
    parseErrors,
    overallAvgElapsedSec:
      overallElapsedSamples > 0
        ? Number((overallElapsedSum / overallElapsedSamples).toFixed(2))
        : null,
    byChannel,
    byDate,
  };

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    printHumanReport(summary, opts);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
