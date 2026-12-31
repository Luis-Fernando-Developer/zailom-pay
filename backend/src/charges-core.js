// Zailom Pay — núcleo puro das cobranças do contrato com o Booking
// (docs/booking-contrato.md). Sem banco, sem rede: toda regra que precisa
// de teste determinístico mora aqui. Valores sempre em centavos inteiros.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const CHARGE_METHODS = new Set(["PIX", "CREDIT_CARD", "DEBIT_CARD", "BOLETO"]);
export const CHARGE_STATUSES = new Set([
  "pending", "paid", "refunded", "cancelled", "failed", "expired", "charged_back",
]);
// Transições aceitas. Estorno/chargeback só depois de pago; nada sai de
// estado final. Reaplicar o mesmo status é no-op idempotente (webhook).
export const CHARGE_TRANSITIONS = {
  pending: ["paid", "cancelled", "failed", "expired"],
  paid: ["refunded", "charged_back"],
  refunded: [], charged_back: [], cancelled: [], failed: [], expired: [],
};
export const WEBHOOK_EVENT_TYPES = {
  paid: "charge.paid",
  refunded: "charge.refunded",
  charged_back: "charge.refunded",
  cancelled: "charge.cancelled",
  expired: "charge.cancelled",
  failed: "charge.failed",
};

export class ChargeError extends Error {
  constructor(message, status = 400, code = "invalid_charge") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Reais (número com até 2 casas) -> centavos inteiros. null se inválido. */
export function toMinor(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const minor = Math.round(value * 100);
  if (Math.abs(value * 100 - minor) > 1e-6) return null; // mais de 2 casas
  return minor;
}
export const fromMinor = (minor) => Number(minor) / 100;

const clean = (v, max = 300) =>
  typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;

/**
 * Valida e normaliza o corpo de POST /v1/charges.
 * Retorna { externalReference, amountMinor, currency, method, description,
 * payer, recipients, splitMinor, autonomousSharePct, returnUrl, metadata }.
 * Lança ChargeError com mensagem clara para o cliente final.
 */
export function validateChargeInput(body) {
  const b = body && typeof body === "object" ? body : {};
  const externalReference = clean(b.external_reference, 160);
  if (!externalReference || !/^[A-Za-z0-9_.:-]{8,160}$/.test(externalReference))
    throw new ChargeError("Referência da cobrança inválida.", 400, "invalid_external_reference");

  const amountMinor = toMinor(b.amount);
  if (!amountMinor || amountMinor <= 0)
    throw new ChargeError("Valor da cobrança inválido.", 400, "invalid_amount");
  if (amountMinor > 1_000_000_000)
    throw new ChargeError("Valor da cobrança acima do limite permitido.", 400, "amount_too_large");

  const currency = typeof b.currency === "string" ? b.currency.toUpperCase() : "BRL";
  if (currency !== "BRL")
    throw new ChargeError("Moeda não suportada. Use BRL.", 400, "unsupported_currency");

  const method = typeof b.method === "string" ? b.method.toUpperCase() : "";
  if (!CHARGE_METHODS.has(method))
    throw new ChargeError("Forma de pagamento não suportada.", 400, "unsupported_method");
  if (method === "DEBIT_CARD")
    throw new ChargeError(
      "Cartão de débito não é aceito no pagamento online. Débito só no " +
      "local, na maquininha da empresa. Online, use cartão de crédito " +
      "ou outro método aceito pela empresa (PIX ou boleto). Nada foi cobrado.",
      422, "debit_card_not_supported");

  const payerIn = b.payer && typeof b.payer === "object" ? b.payer : {};
  const payer = {
    name: clean(payerIn.name, 200),
    email: clean(payerIn.email, 200),
    phone: clean(payerIn.phone, 40),
    cpf_cnpj: clean(payerIn.cpf_cnpj, 30)?.replace(/\D/g, "") || null,
  };
  if (!payer.name && !payer.email && !payer.cpf_cnpj)
    throw new ChargeError("Dados do cliente incompletos para gerar o pagamento.", 400, "invalid_payer");
  if (payer.cpf_cnpj && ![11, 14].includes(payer.cpf_cnpj.length))
    throw new ChargeError("CPF/CNPJ do cliente inválido.", 400, "invalid_payer_document");

  const recIn = b.recipients && typeof b.recipients === "object" ? b.recipients : {};
  const recipients = {
    company_account_id: clean(recIn.company_account_id, 160),
    autonomous_account_id: clean(recIn.autonomous_account_id, 160),
    // Modelo atual do Booking: recebedor KYC identificado pelo
    // participante e/ou pelo rec_ do provedor. Sem preservar estes IDs,
    // a cobrança chegava ao provider sem recebedor e era recusada.
    company_participant_id: clean(recIn.company_participant_id, 160),
    autonomous_participant_id: clean(recIn.autonomous_participant_id, 160),
    company_recipient_id: clean(recIn.company_recipient_id, 160),
    autonomous_recipient_id: clean(recIn.autonomous_recipient_id, 160),
    company_pix_key: clean(recIn.company_pix_key, 200),
    autonomous_pix_key: clean(recIn.autonomous_pix_key, 200),
  };

  const splitIn = b.split && typeof b.split === "object" ? b.split : {};
  const splitMinor = {
    autonomous: toMinor(splitIn.autonomous_amount ?? 0),
    company: toMinor(splitIn.company_amount ?? 0),
    zailom_fee: toMinor(splitIn.zailom_fee_amount ?? 0),
  };
  if (Object.values(splitMinor).some((v) => v === null))
    throw new ChargeError("Divisão de valores inválida.", 400, "invalid_split");
  const splitTotal = splitMinor.autonomous + splitMinor.company + splitMinor.zailom_fee;
  if (splitTotal !== amountMinor)
    throw new ChargeError(
      "A divisão de valores não fecha com o total da cobrança.", 400, "split_mismatch");

  // Nunca reter dinheiro: quem tem parte a receber precisa de destino
  // (chave PIX de repasse direto ou conta no Pay/provedor).
  if (splitMinor.company > 0 && !recipients.company_pix_key && !recipients.company_account_id &&
      !recipients.company_participant_id && !recipients.company_recipient_id)
    throw new ChargeError(
      "A empresa ainda não cadastrou a chave PIX de recebimento. Pagamento online indisponível no momento.",
      422, "company_pix_key_missing");
  if (splitMinor.autonomous > 0 && !recipients.autonomous_pix_key && !recipients.autonomous_account_id &&
      !recipients.autonomous_participant_id && !recipients.autonomous_recipient_id)
    throw new ChargeError(
      "O profissional ainda não cadastrou a chave PIX de recebimento. Pagamento online indisponível no momento.",
      422, "autonomous_pix_key_missing");

  const sharePct = Number(splitIn.autonomous_share_pct ?? 0);
  const returnUrl = clean(b.return_url, 500);
  if (returnUrl) {
    let parsed;
    try { parsed = new URL(returnUrl); } catch { parsed = null; }
    if (!parsed || !["https:", "http:"].includes(parsed.protocol))
      throw new ChargeError("URL de retorno inválida.", 400, "invalid_return_url");
  }
  const metadataIn = b.metadata && typeof b.metadata === "object" && !Array.isArray(b.metadata)
    ? b.metadata : {};
  // Token/PAN/CVV nunca são persistidos (metadata vai para o banco).
  const metadata = Object.fromEntries(Object.entries(metadataIn).filter(([key]) =>
    !/token|card|cvv|pan|password|secret/i.test(key)));

  // Cartão salvo/token do Tokenizer (contrato Booking): só referência
  // opaca (tok_ de uso único ou crd_ reutilizável), nunca PAN/CVV.
  let card = null;
  if (b.card !== undefined && b.card !== null) {
    const cardIn = b.card && typeof b.card === "object" && !Array.isArray(b.card) ? b.card : null;
    if (!cardIn || Object.keys(cardIn).some((key) =>
      /number|pan|cvv|cvc|expir|holder/i.test(key)))
      throw new ChargeError(
        "Envie apenas o token ou o cartão salvo, nunca os dados do cartão.",
        400, "invalid_card");
    if (method === "DEBIT_CARD" ||
        ["debit", "debit_card"].includes(String(cardIn.card_type ?? "").trim().toLowerCase()))
      throw new ChargeError(
        "Cartão de débito não pode ser salvo nem usado no pagamento online. " +
        "Débito só no local, na maquininha da empresa. Online, use cartão " +
        "de crédito ou outro método aceito pela empresa (PIX ou boleto). " +
        "Nada foi cobrado nem salvo.",
        422, "debit_card_not_supported");
    if (method !== "CREDIT_CARD")
      throw new ChargeError(
        "Cartão salvo/token só pode ser usado em cobrança de cartão de crédito.",
        400, "invalid_card_method");
    const token = clean(cardIn.token, 300);
    const cardId = clean(cardIn.card_id, 160);
    const externalCustomerId = clean(cardIn.external_customer_id, 160);
    const save = cardIn.save === true;
    if (Boolean(token) === Boolean(cardId))
      throw new ChargeError(
        "Informe o token do cartão ou um cartão salvo, apenas um dos dois.",
        400, "invalid_card");
    if (token && !/^tok_[A-Za-z0-9_-]{8,}$/.test(token))
      throw new ChargeError("Token do cartão inválido. Gere um novo e tente de novo.", 400, "invalid_card_token");
    if (cardId && !/^crd_[A-Za-z0-9_-]{8,}$/.test(cardId))
      throw new ChargeError("Cartão salvo inválido.", 400, "invalid_saved_card");
    if (externalCustomerId && !/^[A-Za-z0-9_.:-]{1,160}$/.test(externalCustomerId))
      throw new ChargeError("Cliente do cartão inválido.", 400, "invalid_external_customer");
    if ((cardId || save) && !externalCustomerId)
      throw new ChargeError(
        "Para usar ou salvar o cartão, informe o cliente dono dele.",
        400, "external_customer_required");
    if (save && !token)
      throw new ChargeError("Só um cartão novo (token) pode ser salvo na cobrança.", 400, "invalid_card");
    card = { token, card_id: cardId, save, card_type: "credit", external_customer_id: externalCustomerId };
  }

  return {
    externalReference, amountMinor, currency, method,
    description: clean(b.description, 240),
    payer, recipients, splitMinor,
    autonomousSharePct: Number.isFinite(sharePct) ? Math.min(100, Math.max(0, sharePct)) : 0,
    returnUrl, metadata, card,
  };
}

/** Hash estável do pedido normalizado: mesma chave + outro conteúdo = conflito. */
export function chargeRequestHash(input) {
  // O tok_ é de uso único: retry com token novo da MESMA cobrança é
  // replay (devolve a existente), não conflito. O token em si nunca
  // entra no hash gravado — só a presença dele.
  const safe = input.card
    ? { ...input, card: { ...input.card, token: input.card.token ? "present" : null } }
    : input;
  return createHash("sha256").update(JSON.stringify(safe)).digest("hex");
}

/** Idempotência: 'replay' devolve a cobrança existente; 'conflict' é 409. */
export function idempotencyDecision(existingHash, requestHash) {
  if (!existingHash) return "create";
  return existingHash === requestHash ? "replay" : "conflict";
}

export function canTransition(from, to) {
  if (from === to) return true; // reaplicação idempotente
  return (CHARGE_TRANSITIONS[from] ?? []).includes(to);
}

/**
 * Lançamentos da divisão (repasse por beneficiário). No pagamento viram
 * 'paid' (sandbox) ou 'pending' até o provedor confirmar (real); no
 * estorno, todos revertem — a soma revertida é o total da cobrança.
 */
export function splitEntries(input) {
  const entries = [];
  if (input.splitMinor.company > 0) entries.push({
    beneficiaryType: "company", amountMinor: input.splitMinor.company,
    pixKey: input.recipients.company_pix_key,
    accountId: input.recipients.company_account_id ?? input.recipients.company_recipient_id ??
      input.recipients.company_participant_id,
  });
  if (input.splitMinor.autonomous > 0) entries.push({
    beneficiaryType: "autonomous", amountMinor: input.splitMinor.autonomous,
    pixKey: input.recipients.autonomous_pix_key,
    accountId: input.recipients.autonomous_account_id ?? input.recipients.autonomous_recipient_id ??
      input.recipients.autonomous_participant_id,
  });
  if (input.splitMinor.zailom_fee > 0) entries.push({
    beneficiaryType: "zailom_fee", amountMinor: input.splitMinor.zailom_fee,
    pixKey: null, accountId: null,
  });
  return entries;
}

export function refundReversal(entries) {
  return entries.map((e) => ({
    beneficiaryType: e.beneficiaryType ?? e.beneficiary_type,
    amountMinor: Number(e.amountMinor ?? e.amount_minor),
    status: "reversed",
  }));
}

/**
 * Corpo do webhook para o Booking (contrato docs/booking-contrato.md).
 * Estorno parcial confirmado NÃO muda o status da cobrança (segue
 * paid com o retido): o tipo explícito é charge.partially_refunded
 * e o objeto refund (forma pública) diz quanto voltou, quanto foi
 * retido e quanto ainda pode ser estornado — nunca charge.refunded,
 * que o Booking leria como devolução integral.
 */
export function buildWebhookEvent({ eventId, charge, refund = null, type = null }) {
  return {
    id: eventId,
    type: type ?? WEBHOOK_EVENT_TYPES[charge.status] ?? "charge.updated",
    charge: {
      id: charge.id,
      external_reference: charge.external_reference,
      status: charge.status,
      amount: fromMinor(charge.amount_minor),
      paid_at: charge.paid_at ? new Date(charge.paid_at).toISOString() : null,
    },
    ...(refund ? { refund } : {}),
  };
}

/** Assinatura: header `x-zailom-pay-signature: sha256=<HMAC do corpo cru>`. */
export function signWebhookBody(rawBody, secret) {
  return "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex");
}

export function verifyWebhookSignature(rawBody, header, secret) {
  if (!secret || typeof header !== "string") return false;
  const provided = header.trim().toLowerCase().replace(/^sha256=/, "");
  if (!/^[0-9a-f]{64}$/.test(provided)) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const received = Buffer.from(provided, "hex");
  return expected.length === received.length && timingSafeEqual(expected, received);
}

/** Forma pública da cobrança (contrato): sem chave PIX nem dados do pagador. */
export function publicCharge(row) {
  return {
    id: row.id,
    external_reference: row.external_reference,
    status: row.status,
    amount: fromMinor(row.amount_minor),
    currency: row.currency,
    method: row.method,
    checkout_url: row.checkout_url ?? null,
    pix_qr_code: row.pix_qr_code ?? null,
    pix_payload: row.pix_payload ?? null,
    bank_slip_url: row.bank_slip_url ?? null,
    // Cartão salvo mascarado (brand/last4/validade), quando a cobrança
    // usou/salvou um; nunca token, PAN ou CVV.
    saved_card: row.saved_card ?? null,
    paid_at: row.paid_at ? new Date(row.paid_at).toISOString() : null,
    created_at: row.created_at ? new Date(row.created_at).toISOString() : null,
  };
}
