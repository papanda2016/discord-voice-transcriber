const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

export function isRetryableError(err) {
  if (!err) return false;
  if (err.name === "AbortError" || err.name === "TimeoutError") return true;

  const status = err.status ?? err.statusCode ?? err.response?.status;
  if (typeof status === "number" && RETRYABLE_STATUS.has(status)) {
    return true;
  }

  const code = err.code ?? err.cause?.code;
  if (
    ["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "UND_ERR_CONNECT_TIMEOUT"].includes(
      code
    )
  ) {
    return true;
  }

  const msg = String(err.message || "").toLowerCase();
  return (
    msg.includes("timeout") ||
    msg.includes("fetch failed") ||
    msg.includes("rate limit") ||
    msg.includes("resource_exhausted") ||
    msg.includes("unavailable")
  );
}

export async function withTimeout(promiseOrFactory, timeoutMs, label = "operation") {
  let timerId;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      const err = new Error(`${label} timed out after ${timeoutMs}ms`);
      err.name = "TimeoutError";
      reject(err);
    }, timeoutMs);
  });

  try {
    const target =
      typeof promiseOrFactory === "function" ? promiseOrFactory() : promiseOrFactory;
    return await Promise.race([target, timeoutPromise]);
  } finally {
    clearTimeout(timerId);
  }
}

export async function withRetry(
  fn,
  {
    retries = 2,
    baseDelayMs = 1000,
    maxDelayMs = 8000,
    timeoutMs = 60_000,
    label = "task",
    shouldRetry = isRetryableError,
  } = {}
) {
  let lastError;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await withTimeout(fn, timeoutMs, label);
    } catch (err) {
      lastError = err;
      const canRetry = attempt < retries && shouldRetry(err);
      if (!canRetry) break;

      const expDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      const jitter = Math.floor(Math.random() * 300);
      const waitMs = expDelay + jitter;

      console.warn(
        `[${label}] attempt ${attempt + 1}/${retries + 1} failed (${err.message}). Retrying in ${waitMs}ms...`
      );
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }

  throw lastError;
}
