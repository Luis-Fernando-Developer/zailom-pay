// Zailom Pay — núcleo puro do estorno de cobrança paga, integral ou
// parcial (cancelamento de agendamento pago online, com retenção %
// da política da empresa no Booking). Sem banco/rede.
//
// Regras que este módulo fixa:
// - amount omitido estorna o restante ainda não devolvido; amount
//   menor que o restante é estorno parcial (Pix/cartão/boleto pelo
//   provedor) e a cobrança segue paga com o retido. Amount acima do
//   restante é recusado em português antes do provedor.
// - A reversão do split é PROPORCIONAL a todas as fatias (empresa,
//   autônomo e taxa Zailom), pelo maior resto em centavos: a soma
//   revertida é exatamente o valor estornado e o retido de cada
//   fatia é o restante dela. Ex.: R$ 100 (empresa 20/autônomo 70/
//   taxa 10), estorno de R$ 50 reverte 10/35/5 e retém 10/35/5.
//   É a regra neutra enquanto o Booking não decide se a retenção
//   (compensação do horário) deveria ir só para a empresa — se
//   decidir, muda só esta alocação, não o contrato de amount.
// - Status real do estorno: processing | refunded | failed. Nunca
//   "refunded" sem prova do provedor (resposta síncrona, webhook
//   assinado ou consulta). Ambíguo/transitório (rede, timeout, 5xx,
//   429, 400/404/409/422 sem prova terminal, lista vazia, mistura
//   failed+processing) é processing com hold mantido e retry seguro
//   na mesma linha/chave — nunca failed definitivo preso no replay.
//   failed só com prova terminal e zero devolvido (ou parcial com o
//   restante terminalmente falho, hold mantido).
// - Só a parte em estorno fica retida desde o pedido (não sacável);
//   o retido da política continua no saldo. Confirmado, reverte a
//   parte proporcional (pode negativar quem já sacou — futuros
//   créditos compensam e saque/reserva novos ficam bloqueados pelo
//   saldo). Falha definitiva libera a retenção do estorno, aplicando
//   antes qualquer parte que o provedor já tenha devolvido.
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

const BENEFICIARY_ORDER = { company: 0, autonomous: 1, zailom_fee: 2 };

/**
 * Aloca amountMinor proporcionalmente aos pesos (centavos inteiros,
 * maior resto): a soma é EXATAMENTE amountMinor, nenhuma parte passa
 * do próprio peso e o desempate é determinístico (ordem de entrada).
 * Pesos zero recebem zero. Lança se amountMinor > soma dos pesos.
 */
export function allocateProportionalAmount(weights, amountMinor) {
  const list = (Array.isArray(weights) ? weights : [])
    .map((w) => Math.max(0, Math.trunc(Number(w) || 0)));
  const total = list.reduce((sum, w) => sum + w, 0);
  if (!Number.isInteger(amountMinor) || amountMinor < 0 || amountMinor > total)
    throw new ChargeError(
      "Valor do estorno maior que o saldo ainda não devolvido desta cobrança. Nada foi devolvido.",
      422, "refund_amount_exceeds_remaining");
  if (amountMinor === 0 || total === 0) return list.map(() => 0);
  const exact = list.map((w) => (amountMinor * w) / total);
  const result = exact.map((v, i) => Math.min(list[i], Math.floor(v)));
  let leftover = amountMinor - result.reduce((sum, v) => sum + v, 0);
  const byRemainder = list.map((w, i) => i)
    .filter((i) => list[i] > 0)
    .sort((a, b) => (exact[b] - Math.floor(exact[b])) -
      (exact[a] - Math.floor(exact[a])) || a - b);
  for (const i of byRemainder) {
    if (leftover <= 0) break;
    if (result[i] < list[i]) { result[i] += 1; leftover -= 1; }
  }
  return result;
}

/**
 * Plano de reversão proporcional do split para um estorno de
 * refundMinor sobre as fatias atuais. O peso de cada fatia é o que
 * ainda não foi revertido nem está retido por outro estorno
 * (amount - refunded - refund_pending), então estornos parciais
 * sucessivos mantêm a proporção e o último fecha exato no total.
 * Retorna uma linha por fatia (inclusive reversão zero), ordenada
 * empresa -> autônomo -> taxa, com o retido de cada uma.
 */
export function proportionalSplitReversal(entries, refundMinor) {
  const slices = (Array.isArray(entries) ? entries : []).map((entry, index) => {
    const amountMinor = Number(entry.amount_minor ?? entry.amountMinor ?? 0);
    const refundedMinor = Number(
      entry.refunded_amount_minor ?? entry.refundedAmountMinor ?? 0);
    const pendingMinor = Number(
      entry.refund_pending_amount_minor ?? entry.refundPendingAmountMinor ?? 0);
    return {
      index,
      beneficiary_type: entry.beneficiary_type ?? entry.beneficiaryType,
      participant_id: entry.participant_id ?? entry.participantId ?? null,
      amount_minor: amountMinor,
      previously_refunded_minor: refundedMinor,
      remaining_minor: Math.max(0, amountMinor - refundedMinor - pendingMinor),
    };
  }).sort((a, b) =>
    (BENEFICIARY_ORDER[a.beneficiary_type] ?? 9) -
      (BENEFICIARY_ORDER[b.beneficiary_type] ?? 9) || a.index - b.index);
  const reversals = allocateProportionalAmount(
    slices.map((s) => s.remaining_minor), refundMinor);
  return slices.map((slice, i) => ({
    beneficiary_type: slice.beneficiary_type,
    participant_id: slice.participant_id,
    amount_minor: reversals[i],
    retained_amount_minor: slice.remaining_minor - reversals[i],
    slice_amount_minor: slice.amount_minor,
    previously_refunded_minor: slice.previously_refunded_minor,
  }));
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
 * amountMinor. A soma devolvida é por rfd_ distinto (o mesmo rfd_
 * repetido conta uma vez). refunded só com a soma cobrindo o total;
 * failed só quando TODOS os rfd_ estão terminais (failed/refused)
 * — mistura com processing/pending/desconhecido segue processing,
 * porque o que está em andamento ainda pode devolver. Lista vazia
 * é ambígua (o POST pode ter criado sem responder): processing.
 * Falha terminal com parte já devolvida é failed parcial (hold
 * permanece; o retry pede só o restante).
 */
export function classifyProviderRefunds(refunds, amountMinor) {
  const byId = new Map();
  for (const r of Array.isArray(refunds) ? refunds : []) {
    if (!r || typeof r !== "object") continue;
    const entry = {
      id: typeof r.id === "string" && r.id ? r.id : null,
      status: String(r.status ?? "").trim().toLowerCase() || null,
      amountMinor: Number.isInteger(r.amount) ? r.amount
        : Number.isInteger(r.amountMinor) ? r.amountMinor : null,
    };
    if (entry.id) byId.set(entry.id, entry); // última leitura do rfd_ prevalece
    else byId.set(`sem-id-${byId.size}`, entry);
  }
  const list = [...byId.values()];
  const providerRefundIds = list.map((r) => r.id).filter(Boolean);
  const providerStatus = list.map((r) => r.status).filter(Boolean).join(",") || null;
  const refundedMinor = list
    .filter((r) => r.status === "refunded")
    .reduce((sum, r) => sum + (r.amountMinor ?? 0), 0);
  const details = list.filter((r) => r.id).map((r) => ({
    id: r.id, status: r.status, amount_minor: r.amountMinor,
  }));
  const base = { providerRefundIds, providerStatus, refundedMinor,
    providerRefundDetails: details };
  if (!list.length)
    return { ...base, status: "processing", retryable: true,
      code: "refund_confirmation_pending",
      message: "Ainda não foi possível confirmar o desfecho do estorno no provedor. O saldo segue retido e a confirmação será repetida automaticamente sem duplicar." };
  if (amountMinor != null && refundedMinor >= amountMinor)
    return { ...base, status: "refunded", code: null,
      message: "Estorno concluído: o valor foi devolvido ao cliente pelo mesmo meio de pagamento." };
  if (list.every((r) => r.status === "refunded")) {
    // Todos devolvidos mas soma abaixo do total (ou valor ausente):
    // parcial/ambíguo, nunca fecha nem falha o integral.
    if (amountMinor == null && refundedMinor > 0)
      return { ...base, status: "refunded", code: null,
        message: "Estorno concluído: o valor foi devolvido ao cliente pelo mesmo meio de pagamento." };
    return { ...base, status: "processing", retryable: true, partial: refundedMinor > 0,
      code: "refund_partial_processing",
      message: "Parte do valor já foi devolvida e o restante do estorno segue em andamento. O saldo continua retido." };
  }
  const inFlight = list.some((r) =>
    PROVIDER_PROCESSING.has(r.status) || !r.status ||
    (r.status !== "refunded" && !PROVIDER_FAILED.has(r.status)));
  if (inFlight) {
    const awaiting = list.some((r) => r.status === "awaiting_bank_details");
    return { ...base, status: "processing", retryable: true,
      partial: refundedMinor > 0,
      code: awaiting ? "refund_awaiting_bank_details" : "refund_processing",
      message: awaiting
        ? "Estorno em andamento: aguardando os dados bancários do cliente para devolver o valor do boleto. O saldo segue retido."
        : "Estorno em processamento no provedor. O saldo segue retido até a confirmação." };
  }
  // Restou só refunded + failed/refused terminais.
  if (refundedMinor > 0)
    return { ...base, status: "failed", retryable: true, partial: true,
      code: "refund_partial_failed",
      message: "Parte do valor foi devolvida, mas o restante do estorno falhou no provedor. O saldo segue retido e o restante será tentado novamente automaticamente." };
  return { ...base, status: "failed", retryable: true,
    code: "refund_refused",
    message: "O estorno foi recusado pelo provedor de pagamento. Nada foi devolvido ao cliente." };
}

// ---------------------------------------------------------------------------
// Retry seguro do estorno (worker em charges.js)
// ---------------------------------------------------------------------------

/** Backoff entre tentativas automáticas (segundos), com jitter ±20%. */
export const REFUND_RETRY_BACKOFF_SECONDS = [30, 60, 120, 300, 900, 1800, 3600];
/** Teto do retry automático ambíguo/transitório: 24h, depois fila manual. */
export const REFUND_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
/** failed terminal retryável: no máximo 3 novas tentativas espaçadas. */
export const REFUND_FAILED_MAX_RETRIES = 3;
/** Erros que nunca adianta repetir sozinho: para e alerta (manual). */
export const REFUND_NON_RETRYABLE_CODES = new Set([
  "refund_provider_charge_missing", "refund_not_refundable",
  "chargeback", "invalid_transition",
]);

/**
 * Delay da próxima tentativa. retryAfterSeconds do provedor (429)
 * prevalece se maior; jitter evita rajada sincronizada. random é
 * injetável p/ teste determinístico.
 */
export function refundRetryDelaySeconds(retryCount, retryAfterSeconds, random = Math.random) {
  const idx = Math.min(Math.max(Number(retryCount) || 0, 0),
    REFUND_RETRY_BACKOFF_SECONDS.length - 1);
  const base = REFUND_RETRY_BACKOFF_SECONDS[idx];
  const jittered = Math.round(base * (0.8 + 0.4 * Math.min(Math.max(random(), 0), 1)));
  const floor = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
    ? Math.ceil(retryAfterSeconds) : 0;
  return Math.max(jittered, floor, 5);
}

/**
 * Decide o destino de um desfecho não-refunded:
 * - "retry": processing, hold mantido, next_attempt_at agendado;
 * - "manual": janela de 24h esgotada ou erro não-retryável — fila
 *   manual, hold mantido, sem liberar saldo;
 * - "failed": prova terminal e retries de failed esgotados — só aí
 *   failed definitivo (hold libera apenas se zero devolvido total).
 * outcome.retryable=false / código não-retryável => manual direto,
 * salvo prova terminal zero (failed imediato, ex.: sem transação).
 */
export function refundRetryDecision({ outcome, retryCount = 0, now = Date.now(),
  deadlineAt = null }) {
  const code = outcome?.code ?? null;
  if (outcome?.status === "refunded") return { action: "done" };
  const terminalFailed = outcome?.status === "failed";
  if (REFUND_NON_RETRYABLE_CODES.has(code) || outcome?.retryable === false)
    return terminalFailed && !(Number(outcome?.refundedMinor) > 0)
      ? { action: "failed", reason: "non_retryable" }
      : { action: "manual", reason: "non_retryable" };
  if (terminalFailed && retryCount >= REFUND_FAILED_MAX_RETRIES)
    return { action: "failed", reason: "failed_retries_exhausted" };
  if (deadlineAt != null && now >= deadlineAt)
    return terminalFailed
      ? { action: "failed", reason: "window_exhausted" }
      : { action: "manual", reason: "window_exhausted" };
  return { action: "retry",
    delaySeconds: refundRetryDelaySeconds(retryCount, outcome?.retryAfterSeconds) };
}

/** Mescla detalhes por rfd_ (última leitura prevalece), sem duplicar soma. */
export function mergeProviderRefundDetails(existing, incoming) {
  const byId = new Map();
  for (const list of [existing, incoming])
    for (const d of Array.isArray(list) ? list : [])
      if (d && typeof d.id === "string" && d.id)
        byId.set(d.id, {
          id: d.id,
          status: typeof d.status === "string" ? d.status : null,
          amount_minor: Number.isInteger(d.amount_minor) ? d.amount_minor
            : Number.isInteger(d.amount) ? d.amount : null,
        });
  return [...byId.values()];
}

/** Soma devolvida por rfd_ distinto a partir dos detalhes gravados. */
export function refundedMinorFromDetails(details) {
  return mergeProviderRefundDetails([], details)
    .filter((d) => d.status === "refunded")
    .reduce((sum, d) => sum + (d.amount_minor ?? 0), 0);
}

const brl = (minor) =>
  `R$ ${(Number(minor) / 100).toFixed(2).replace(".", ",")}`;

/** O estorno devolve menos que o total da cobrança? */
export function refundIsPartial(row) {
  if (!row) return false;
  if (typeof row.is_partial === "boolean") return row.is_partial;
  const chargeMinor = Number(row.charge_amount_minor ?? row.amount_minor ?? 0);
  return Number(row.amount_minor ?? 0) < chargeMinor;
}

/** Mensagem em português do estado gravado do estorno. */
export function refundMessage(refund) {
  if (!refund) return null;
  if (refund.failure_message) return refund.failure_message;
  const partial = refundIsPartial(refund);
  if (refund.status === "refunded")
    return partial
      ? `Estorno parcial concluído: ${brl(refund.amount_minor)} foi devolvido ao cliente pelo mesmo meio de pagamento. O valor retido segue dividido proporcionalmente entre empresa, profissional e taxa.`
      : "Estorno concluído: o valor foi devolvido ao cliente pelo mesmo meio de pagamento e a divisão de saldos foi revertida.";
  if (refund.status === "failed")
    return Number(refund.refunded_amount_minor ?? 0) > 0
      ? "Parte do valor foi devolvida, mas o restante do estorno falhou. O saldo segue retido para nova tentativa."
      : "O estorno falhou e nada foi devolvido ao cliente. Tente novamente com uma nova chave de idempotência.";
  if (refund.manual_queue_at)
    return "O estorno aguarda revisão manual: ainda não foi possível confirmar o desfecho no provedor. A parte em estorno segue retida (não sacável).";
  return partial
    ? `Estorno parcial de ${brl(refund.amount_minor)} em processamento no provedor. Só essa parte da divisão segue retida (não sacável) até a confirmação; o retido continua no saldo.`
    : "Estorno em processamento no provedor. O saldo da divisão segue retido (não sacável) até a confirmação.";
}

/**
 * Forma pública do estorno (contrato com o Booking). amount é o
 * valor DESTE estorno (reais); charge_amount é o total da cobrança;
 * total_refunded_amount é o acumulado já devolvido incluindo este
 * (quando confirmado) e remaining_amount é o que ainda pode ser
 * estornado depois dele. split_reversal mostra, por fatia, quanto
 * este estorno reverte e quanto fica retido (proporcional).
 */
export function publicRefund(row) {
  if (!row) return null;
  const amountMinor = Number(row.amount_minor ?? 0);
  const chargeMinor = Number(row.charge_amount_minor ?? amountMinor);
  const refundedBeforeMinor = Number(row.refunded_before_minor ?? 0);
  const totalRefundedMinor = row.total_refunded_minor != null
    ? Number(row.total_refunded_minor)
    : row.status === "refunded"
      ? refundedBeforeMinor + amountMinor
      : refundedBeforeMinor + Number(row.refunded_amount_minor ?? 0);
  return {
    id: row.id,
    charge_id: row.charge_id,
    status: row.status,
    amount: fromMinor(amountMinor),
    is_partial: refundIsPartial(row),
    completes_refund: refundedBeforeMinor + amountMinor >= chargeMinor,
    charge_amount: fromMinor(chargeMinor),
    refunded_amount: fromMinor(row.refunded_amount_minor ?? 0),
    total_refunded_amount: fromMinor(totalRefundedMinor),
    remaining_amount: fromMinor(Math.max(0, chargeMinor - totalRefundedMinor)),
    split_reversal: (Array.isArray(row.split_reversal) ? row.split_reversal : [])
      .map((slice) => ({
        beneficiary_type: slice.beneficiary_type,
        amount: fromMinor(slice.amount_minor ?? 0),
        retained_amount: fromMinor(slice.retained_amount_minor ?? 0),
      })),
    currency: row.currency ?? "BRL",
    reason: row.reason ?? null,
    provider_refund_ids: Array.isArray(row.provider_refund_ids)
      ? row.provider_refund_ids : [],
    provider_status: row.provider_status ?? null,
    failure_code: row.status === "failed" ? (row.failure_code ?? null) : null,
    message: refundMessage(row),
    attempts: Number(row.attempts ?? 0),
    next_attempt_at: row.next_attempt_at
      ? new Date(row.next_attempt_at).toISOString() : null,
    manual_review: Boolean(row.manual_queue_at),
    requested_at: row.created_at ? new Date(row.created_at).toISOString() : null,
    completed_at: row.completed_at ? new Date(row.completed_at).toISOString() : null,
  };
}
