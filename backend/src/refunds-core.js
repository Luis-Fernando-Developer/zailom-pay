// Zailom Pay — núcleo puro do estorno integral de cobrança paga
// (cancelamento de agendamento pago online). Sem banco/rede.
//
// Regras que este módulo fixa:
// - Estorno é integral (Pix/cartão/boleto pelo provedor); parcial não
//   é aceito neste contrato — valor divergente é recusado em português
//   antes de qualquer chamada ao provedor.
// - Status real do estorno: processing | refunded | failed. Nunca
//   "refunded" sem prova do provedor (resposta síncrona, webhook
//   assinado ou consulta); falha/recusa do provedor é failed, não
//   processing eterno; erro de rede/timeout é processing (desfecho
//   desconhecido, reconcilia repetindo com a mesma chave).
// - A divisão (split) fica retida (refund_pending) desde o pedido:
//   saldo em estorno não é sacável. Confirmado, reverte tudo (pode
//   negativar quem já sacou — futuros créditos compensam e saque/
//   reserva novos ficam bloqueados pelo saldo). Falha definitiva sem
//   devolução parcial devolve as fatias a paid.
import { createHash } from "node:crypto";
import { ChargeError, fromMinor, toMinor } from "./charges-core.js";

export const REFUND_STATUSES = new Set(["processing", "refunded", "failed"]);
export const DEFAULT_REFUND_REASON = "Cancelamento do agendamento pago online";

// Status de reembolso da Z2PAY (docs.z2pay.com/pt-BR/refunds):
// terminais refunded/refused/failed; os demais seguem em andamento
// (boleto pode aguardar dados bancários do comprador).
const PROVIDER_PROCESSING = new Set([
  "pending", "approved", "processing", "awaiting_bank_details",
  "bank_details_received", "invalid_bank_details", "ted_processing",
]);
const PROVIDER_FAILED = new Set(["failed", "refused"]);

const clean = (v, max) =>
  typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;

/**
 * Normaliza o pedido de estorno do Booking.
 * Identificador: charge_id (uuid do Pay), payment_id (pay_ da Z2PAY),
 * provider_charge_id (txn_) ou external_reference — o handler resolve
 * qualquer um dentro do produto. Idempotency-Key: header ou corpo;
 * sem chave, o handler deriva uma estável da cobrança (repetir não
 * duplica; para tentar de novo após failed, enviar chave nova).
 */
export function validateRefundInput(body, headerKey) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const refs = {
    charge_id: clean(b.charge_id ?? b.chargeId, 200),
    payment_id: clean(b.payment_id ?? b.paymentId, 200),
    provider_charge_id: clean(b.provider_charge_id ?? b.providerChargeId, 200),
    external_reference: clean(b.external_reference ?? b.externalReference, 200),
  };
  const reason = clean(b.reason, 1000) ?? DEFAULT_REFUND_REASON;
  let amountMinor = null;
  if (b.amount !== undefined && b.amount !== null) {
    amountMinor = toMinor(b.amount);
    if (!amountMinor || amountMinor <= 0)
      throw new ChargeError("Valor do estorno inválido.", 400, "invalid_amount");
  }
  const key = clean(headerKey, 200) ?? clean(b.idempotency_key ?? b.idempotencyKey, 200);
  if (key && !/^[A-Za-z0-9_.:-]{8,200}$/.test(key))
    throw new ChargeError(
      "Chave de idempotência inválida. Envie o header Idempotency-Key estável do cancelamento.",
      400, "invalid_idempotency_key");
  return { refs, reason, amountMinor, idempotencyKey: key };
}

/** Hash do pedido: mesma chave + outro conteúdo = conflito 409. */
export function refundRequestHash({ chargeId, amountMinor, reason }) {
  return createHash("sha256")
    .update(JSON.stringify({ chargeId, amountMinor, reason }))
    .digest("hex");
}

/**
 * Extrai os reembolsos da resposta da Z2PAY. O estorno da transação
 * responde {refunds, processResults:[{success, refund}]} — o
 * processResults traz o estado atualizado após o processamento e
 * prevalece sobre a lista inicial de mesmo id. O estorno de um
 * pagamento responde no singular {refund, processResult}.
 */
export function extractProviderRefunds(data) {
  const root = data?.data && typeof data.data === "object" ? data.data : data;
  const byId = new Map();
  const add = (refund) => {
    if (!refund || typeof refund !== "object") return;
    const id = typeof refund.id === "string" ? refund.id : null;
    const key = id ?? `sem-id-${byId.size}`;
    byId.set(key, { ...(byId.get(key) ?? {}), ...refund });
  };
  if (Array.isArray(root?.refunds)) root.refunds.forEach(add);
  if (root?.refund) add(root.refund);
  if (Array.isArray(root?.processResults))
    root.processResults.forEach((r) => add(r?.refund));
  if (root?.processResult?.refund) add(root.processResult.refund);
  return [...byId.values()];
}

/**
 * Classifica os reembolsos do provedor para um estorno integral de
 * amountMinor. refunded só com a soma devolvida cobrindo o total;
 * failed/refused sem devolução é falha definitiva; falha com parte
 * já devolvida é failed parcial (a retenção do saldo permanece e uma
 * nova chave estorna o restante — o provedor só devolve o que falta).
 */
export function classifyProviderRefunds(refunds, amountMinor) {
  const list = (Array.isArray(refunds) ? refunds : []).map((r) => ({
    id: typeof r?.id === "string" ? r.id : null,
    status: String(r?.status ?? "").trim().toLowerCase() || null,
    amountMinor: Number.isInteger(r?.amount) ? r.amount : null,
  }));
  const providerRefundIds = list.map((r) => r.id).filter(Boolean);
  const providerStatus = list.map((r) => r.status).filter(Boolean).join(",") || null;
  const refundedMinor = list
    .filter((r) => r.status === "refunded")
    .reduce((sum, r) => sum + (r.amountMinor ?? 0), 0);
  const base = { providerRefundIds, providerStatus, refundedMinor };
  if (!list.length)
    return { ...base, status: "failed", code: "refund_provider_invalid_response",
      message: "O provedor não confirmou nenhum estorno para esta cobrança. Nada foi devolvido; tente novamente com uma nova chave de idempotência." };
  if (list.every((r) => r.status === "refunded") &&
      (amountMinor == null || refundedMinor >= amountMinor))
    return { ...base, status: "refunded", code: null,
      message: "Estorno concluído: o valor foi devolvido ao cliente pelo mesmo meio de pagamento." };
  if (list.some((r) => PROVIDER_FAILED.has(r.status))) {
    if (refundedMinor > 0)
      return { ...base, status: "failed", code: "refund_partial_failed", partial: true,
        message: "Parte do valor foi devolvida, mas o restante do estorno falhou no provedor. O saldo segue retido; tente novamente com uma nova chave de idempotência para estornar o restante." };
    return { ...base, status: "failed", code: "refund_refused",
      message: "O estorno foi recusado pelo provedor de pagamento. Nada foi devolvido ao cliente e o saldo foi liberado de volta." };
  }
  if (list.some((r) => r.status === "awaiting_bank_details"))
    return { ...base, status: "processing", code: "refund_awaiting_bank_details",
      message: "Estorno em andamento: aguardando os dados bancários do cliente para devolver o valor do boleto. O saldo segue retido." };
  if (list.some((r) => PROVIDER_PROCESSING.has(r.status)) ||
      refundedMinor > 0 || list.some((r) => r.status && !PROVIDER_FAILED.has(r.status)))
    return { ...base, status: "processing", code: "refund_processing",
      message: "Estorno em processamento no provedor. O saldo segue retido até a confirmação; consulte o status do estorno." };
  return { ...base, status: "processing", code: "refund_confirmation_pending",
    message: "Ainda não foi possível confirmar o desfecho do estorno no provedor. O saldo segue retido; repita a consulta com a mesma chave de idempotência." };
}

/** Mensagem em português do estado gravado do estorno. */
export function refundMessage(refund) {
  if (!refund) return null;
  if (refund.failure_message) return refund.failure_message;
  if (refund.status === "refunded")
    return "Estorno concluído: o valor foi devolvido ao cliente pelo mesmo meio de pagamento e a divisão de saldos foi revertida.";
  if (refund.status === "failed")
    return "O estorno falhou e nada foi devolvido ao cliente. Tente novamente com uma nova chave de idempotência.";
  return "Estorno em processamento no provedor. O saldo da divisão segue retido (não sacável) até a confirmação.";
}

/** Forma pública do estorno (contrato com o Booking). */
export function publicRefund(row) {
  if (!row) return null;
  return {
    id: row.id,
    charge_id: row.charge_id,
    status: row.status,
    amount: fromMinor(row.amount_minor),
    currency: row.currency ?? "BRL",
    reason: row.reason ?? null,
    provider_refund_ids: Array.isArray(row.provider_refund_ids)
      ? row.provider_refund_ids : [],
    provider_status: row.provider_status ?? null,
    failure_code: row.status === "failed" ? (row.failure_code ?? null) : null,
    message: refundMessage(row),
    attempts: Number(row.attempts ?? 0),
    requested_at: row.created_at ? new Date(row.created_at).toISOString() : null,
    completed_at: row.completed_at ? new Date(row.completed_at).toISOString() : null,
  };
}
