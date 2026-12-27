// Zailom Pay — transporte Z2PAY (docs.z2pay.com).
// Auth: header x-api-key. Sandbox: https://api.sandbox.z2pay.com/v1;
// produção: https://api.z2pay.com/v1. Idempotency-Key nos endpoints
// de escrita. Payloads moram nos módulos de recurso (z2pay-core.js,
// charge-provider.js, product-recipients.js, recipients-balance.js);
// aqui só o transporte, sem adivinhar caminho.
const DEFAULT_TIMEOUT_MS = 15000;

/** Retry-After (segundos ou data HTTP) -> segundos, ou null. */
export function parseRetryAfterSeconds(value, now = Date.now()) {
  if (value == null) return null;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return Number(text);
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 1000)) : null;
}

export async function z2payRequest({
  method = "GET", path, body, idempotencyKey,
  timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env, fetchImpl = fetch,
} = {}) {
  if (env.Z2PAY_ENABLED !== "true") {
    const error = new Error("Integração Z2PAY desabilitada.");
    error.code = "Z2PAY_DISABLED";
    throw error;
  }
  const apiKey = env.Z2PAY_API_KEY;
  const baseUrl = env.Z2PAY_API_BASE_URL;
  if (!apiKey || !baseUrl) {
    const error = new Error("Configure Z2PAY_API_KEY e Z2PAY_API_BASE_URL no ambiente do backend.");
    error.code = "Z2PAY_NOT_CONFIGURED";
    throw error;
  }
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || path.includes("..")) {
    throw new TypeError("Caminho relativo inválido para a API Z2PAY.");
  }
  const base = new URL(baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");
  if (base.protocol !== "https:" && env.NODE_ENV === "production") {
    throw new Error("A URL da API Z2PAY deve usar HTTPS em produção.");
  }
  const url = new URL(path.slice(1), base);
  if (url.origin !== base.origin) throw new Error("Destino externo inválido.");

  const headers = { accept: "application/json", "x-api-key": apiKey };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const response = await fetchImpl(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const raw = await response.text();
  let data = null;
  if (raw) {
    try { data = JSON.parse(raw); }
    catch { data = { raw: raw.slice(0, 2000) }; }
  }
  if (!response.ok) {
    // Erro Z2PAY: { error: { code, message, issues[], details } }.
    // A chave estável (issues[].key / details.code) é o contrato de
    // automação; a mensagem é texto humano e pode mudar.
    const issueKey = Array.isArray(data?.error?.issues)
      ? data.error.issues.find((i) => typeof i?.key === "string")?.key : null;
    const error = new Error(
      data?.error?.message || data?.message ||
      (typeof data?.error === "string" ? data.error : null) ||
      `Z2PAY respondeu HTTP ${response.status}.`);
    error.code = issueKey || data?.error?.details?.code || data?.error?.code ||
      data?.code || `Z2PAY_HTTP_${response.status}`;
    error.status = response.status;
    error.details = data;
    // 429/503: quem chama agenda pelo Retry-After, nunca descarta.
    error.retryAfterSeconds = parseRetryAfterSeconds(
      response.headers?.get?.("retry-after"));
    throw error;
  }
  return { status: response.status, data,
    retryAfterSeconds: parseRetryAfterSeconds(
      response.headers?.get?.("retry-after")) };
}

export function getZ2PayReadiness(env = process.env) {
  const environment = env.Z2PAY_ENVIRONMENT ?? "sandbox";
  return {
    provider: "z2pay",
    environment,
    enabled: env.Z2PAY_ENABLED === "true",
    configured: Boolean(env.Z2PAY_API_KEY && env.Z2PAY_API_BASE_URL),
    webhookSecretConfigured: Boolean(env.Z2PAY_WEBHOOK_SECRET),
    liveMoneyMovementEnabled:
      env.Z2PAY_ENABLED === "true" && environment === "production" &&
      (env.ZAILOM_PAY_CHARGE_PROVIDER ?? "sandbox") === "z2pay",
  };
}
