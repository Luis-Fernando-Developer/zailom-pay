const DEFAULT_TIMEOUT_MS = 15000;

/**
 * Minimal Z2PAY transport. Endpoint payloads belong in resource-specific
 * methods once their current OpenAPI contracts are mapped. Never guess paths.
 */
export async function z2payRequest({method="GET",path,body,idempotencyKey,timeoutMs=DEFAULT_TIMEOUT_MS}={}) {
  if (process.env.Z2PAY_ENABLED !== "true") {
    const error = new Error("Integração Z2PAY desabilitada.");
    error.code = "Z2PAY_DISABLED";
    throw error;
  }
  const apiKey = process.env.Z2PAY_API_KEY;
  const baseUrl = process.env.Z2PAY_API_BASE_URL;
  if (!apiKey || !baseUrl) {
    const error = new Error("Configure Z2PAY_API_KEY e Z2PAY_API_BASE_URL no ambiente do backend.");
    error.code = "Z2PAY_NOT_CONFIGURED";
    throw error;
  }
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || path.includes("..")) {
    throw new TypeError("Caminho relativo inválido para a API Z2PAY.");
  }
  const base = new URL(baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");
  if (base.protocol !== "https:" && process.env.NODE_ENV === "production") {
    throw new Error("A URL da API Z2PAY deve usar HTTPS em produção.");
  }
  const url = new URL(path.slice(1), base);
  if (url.origin !== base.origin) throw new Error("Destino externo inválido.");

  // Confirmado no Sandbox da conta: x-api-key retorna HTTP 200; Bearer retorna 401.
  const headers = {accept:"application/json","x-api-key":apiKey};
  if (body !== undefined) headers["content-type"]="application/json";
  if (idempotencyKey) headers["idempotency-key"]=idempotencyKey;
  const response = await fetch(url, {
    method,
    headers,
    body:body===undefined?undefined:JSON.stringify(body),
    signal:AbortSignal.timeout(timeoutMs)
  });
  const raw = await response.text();
  let data = null;
  if (raw) {
    try { data=JSON.parse(raw); }
    catch { data={raw:raw.slice(0,2000)}; }
  }
  if (!response.ok) {
    const error = new Error(data?.message || data?.error || `Z2PAY respondeu HTTP ${response.status}.`);
    error.code = data?.code || `Z2PAY_HTTP_${response.status}`;
    error.status = response.status;
    error.details = data;
    throw error;
  }
  return {status:response.status,data};
}

export function getZ2PayReadiness() {
  const environment = process.env.Z2PAY_ENVIRONMENT ?? "sandbox";
  return {
    provider:"z2pay",
    environment,
    enabled:process.env.Z2PAY_ENABLED === "true",
    configured:Boolean(process.env.Z2PAY_API_KEY && process.env.Z2PAY_API_BASE_URL),
    webhookSecretConfigured:Boolean(process.env.Z2PAY_WEBHOOK_SECRET),
    liveMoneyMovementEnabled:process.env.Z2PAY_ENABLED === "true" && environment === "production"
  };
}
