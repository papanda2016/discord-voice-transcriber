export const ERROR_CODES = {
  FILE_TOO_LARGE: "FILE_TOO_LARGE",
  DOWNLOAD_FAILED: "DOWNLOAD_FAILED",
  TIMEOUT: "TIMEOUT",
  RATE_LIMIT: "RATE_LIMIT",
  UPSTREAM_UNAVAILABLE: "UPSTREAM_UNAVAILABLE",
  AUTH_OR_CONFIG: "AUTH_OR_CONFIG",
  INVALID_AUDIO: "INVALID_AUDIO",
  UNKNOWN: "UNKNOWN",
};

export class BotError extends Error {
  constructor(code, userMessage, { cause, retryable = false } = {}) {
    super(userMessage, { cause });
    this.name = "BotError";
    this.code = code;
    this.userMessage = userMessage;
    this.retryable = retryable;
  }
}

export function classifyError(err) {
  if (err instanceof BotError) {
    return err;
  }

  if (err?.name === "TimeoutError" || err?.name === "AbortError") {
    return new BotError(
      ERROR_CODES.TIMEOUT,
      "処理がタイムアウトしました。音声が長い場合は分割するか、少し時間を置いて 🔁 で再実行してください。",
      { cause: err, retryable: true }
    );
  }

  const status = err?.status ?? err?.statusCode ?? err?.response?.status;

  if (status === 429) {
    return new BotError(
      ERROR_CODES.RATE_LIMIT,
      "APIの利用上限（レート制限）に達しました。1分ほど待ってから 🔁 で再実行してください。",
      { cause: err, retryable: true }
    );
  }

  if (status === 401 || status === 403) {
    return new BotError(
      ERROR_CODES.AUTH_OR_CONFIG,
      "APIキーまたは権限の設定エラーが発生しました。管理者に環境変数（GEMINI_API_KEY / Bot権限）を確認してもらってください。",
      { cause: err, retryable: false }
    );
  }

  if (status === 400) {
    return new BotError(
      ERROR_CODES.INVALID_AUDIO,
      "音声データの形式または内容がAPIに受理されませんでした。別の形式（mp3 / m4a / ogg など）でお試しください。",
      { cause: err, retryable: false }
    );
  }

  if (typeof status === "number" && [500, 502, 503, 504].includes(status)) {
    return new BotError(
      ERROR_CODES.UPSTREAM_UNAVAILABLE,
      `文字起こしAPI側が一時的に不安定です（HTTP ${status}）。しばらくして 🔁 で再実行してください。`,
      { cause: err, retryable: true }
    );
  }

  const msg = String(err?.message || "").toLowerCase();
  if (msg.includes("download failed")) {
    return new BotError(
      ERROR_CODES.DOWNLOAD_FAILED,
      "Discord上の音声ファイルを取得できませんでした。通信状態を確認して 🔁 で再実行してください。",
      { cause: err, retryable: true }
    );
  }

  if (msg.includes("files api processing failed")) {
    return new BotError(
      ERROR_CODES.INVALID_AUDIO,
      "大容量音声のサーバー処理に失敗しました。短く切るか形式を変えて再送してください。",
      { cause: err, retryable: false }
    );
  }

  return new BotError(
    ERROR_CODES.UNKNOWN,
    "文字起こし中に予期しないエラーが発生しました。必要に応じて 🔁 で再実行してください。",
    { cause: err, retryable: true }
  );
}

export function formatErrorReply(err) {
  const classified = classifyError(err);
  const badgeMap = {
    [ERROR_CODES.FILE_TOO_LARGE]: "サイズ超過",
    [ERROR_CODES.DOWNLOAD_FAILED]: "ダウンロード失敗",
    [ERROR_CODES.TIMEOUT]: "タイムアウト",
    [ERROR_CODES.RATE_LIMIT]: "レート制限",
    [ERROR_CODES.UPSTREAM_UNAVAILABLE]: "API障害",
    [ERROR_CODES.AUTH_OR_CONFIG]: "設定・権限エラー",
    [ERROR_CODES.INVALID_AUDIO]: "音声形式エラー",
    [ERROR_CODES.UNKNOWN]: "不明なエラー",
  };

  const label = badgeMap[classified.code] || "エラー";
  return `❌ **${label}**：${classified.userMessage}`;
}
