import fsp from "node:fs/promises";
import path from "node:path";

function normalizeTermEntry(entry) {
  if (typeof entry === "string") {
    const term = entry.trim();
    return term ? { term, aliases: [] } : null;
  }
  if (!entry || typeof entry !== "object") return null;

  const term = String(entry.term ?? "").trim();
  if (!term) return null;

  const aliases = Array.isArray(entry.aliases)
    ? entry.aliases.map((a) => String(a).trim()).filter(Boolean)
    : [];

  return { term, aliases };
}

async function readGlossaryJsonSafe(filePath) {
  if (!filePath) return null;
  try {
    const rawJson = await fsp.readFile(path.resolve(filePath), "utf8");
    const parsed = JSON.parse(rawJson);
    return {
      notes: typeof parsed.notes === "string" ? parsed.notes.trim() : "",
      terms: Array.isArray(parsed.terms) ? parsed.terms : [],
    };
  } catch (err) {
    if (err?.code !== "ENOENT") {
      console.warn(`Failed to load glossary JSON (${filePath}):`, err);
    }
    return null;
  }
}

export async function loadGlossary({
  channelId = "",
  jsonPath = process.env.GLOSSARY_PATH || "./glossary.json",
  glossaryDir = process.env.GLOSSARY_DIR || "./glossaries",
  envTerms = process.env.GLOSSARY_TERMS || "",
  maxTerms = 150,
} = {}) {
  const map = new Map();
  const noteList = [];

  const addEntry = (raw) => {
    const normalized = normalizeTermEntry(raw);
    if (!normalized) return;

    const key = normalized.term.toLowerCase();
    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        term: normalized.term,
        aliases: new Set(normalized.aliases),
      });
    } else {
      for (const alias of normalized.aliases) {
        existing.aliases.add(alias);
      }
    }
  };

  const baseJson = await readGlossaryJsonSafe(jsonPath);
  if (baseJson) {
    if (baseJson.notes) noteList.push(baseJson.notes);
    for (const item of baseJson.terms) addEntry(item);
  }

  if (channelId && glossaryDir) {
    const safeChannelId = String(channelId).replace(/[^0-9]/g, "");
    if (safeChannelId) {
      const channelJsonPath = path.join(glossaryDir, `${safeChannelId}.json`);
      const channelJson = await readGlossaryJsonSafe(channelJsonPath);
      if (channelJson) {
        if (channelJson.notes) noteList.push(channelJson.notes);
        for (const item of channelJson.terms) addEntry(item);
      }
    }
  }

  if (envTerms) {
    for (const token of envTerms.split(/[,、\r\n]+/)) {
      addEntry(token);
    }
  }

  const terms = Array.from(map.values())
    .slice(0, maxTerms)
    .map(({ term, aliases }) => ({
      term,
      aliases: Array.from(aliases),
    }));

  return {
    terms,
    notes: noteList.join(" / "),
  };
}

export function buildTranscriptionPrompt(glossary = { terms: [], notes: "" }) {
  const baseLines = [
    "この音声メモを日本語で文字起こししてください。",
    "1. summary: 1〜3行の簡潔な要約",
    "2. todos: 音声内に言及されたタスクや次のアクション（なければ空配列）",
    "3. transcript: フィラー（えー・あー）を軽く整え、句読点と段落を補った全文",
  ];

  if (glossary.terms.length > 0) {
    const formattedTerms = glossary.terms
      .map(({ term, aliases }) =>
        aliases.length > 0
          ? `- ${term}（別名/誤変換候補: ${aliases.join(", ")}）`
          : `- ${term}`
      )
      .join("\n");

    baseLines.push(
      "",
      "【固有名詞・用語集（該当する発音があればこの表記に統一）】",
      formattedTerms
    );
  }

  if (glossary.notes) {
    baseLines.push("", `【表記ルール補足】\n${glossary.notes}`);
  }

  return baseLines.join("\n");
}
