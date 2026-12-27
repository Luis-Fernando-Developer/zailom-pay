// Zailom Pay — núcleo puro do cartão salvo Z2PAY (docs.z2pay.com:
// Tokenizer, Cartões, Clientes). Sem banco, sem rede.
// Regra de ouro: PAN/CVV nunca chegam aqui; o tok_ do Tokenizer é de
// uso único, só trafega na chamada ao provedor e nunca é gravado/logado.
import { ChargeError } from "./charges-core.js";

const clean = (v, max = 300) =>
  typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;

export const EXTERNAL_CUSTOMER_RE = /^[A-Za-z0-9_.:-]{1,160}$/;
export const CARD_TOKEN_RE = /^tok_[A-Za-z0-9_-]{8,}$/;
export const SAVED_CARD_RE = /^crd_[A-Za-z0-9_-]{8,}$/;

/**
 * Validação real ao salvar: a Z2PAY não tem pré-autorização/captura nem
 * valida no POST /customers/:id/cards (salva sem passar pelo gateway).
 * O caminho documentado é o mesmo da troca de cartão de assinatura:
 * cobrança pequena aprovada pelo emissor + estorno imediato. R$ 1,23 é
 * o valor que a própria Z2PAY usa nessa validação.
 */
export const CARD_VALIDATION_AMOUNT_MINOR = 123;
export const CARD_VALIDATION_NOTICE =
  "Só cartão de crédito pode ser salvo para pagar online. Cartão de " +
  "débito não é aceito no pagamento online: débito só no local, na " +
  "maquininha da empresa (ou use PIX, boleto ou crédito, se a empresa " +
  "aceitar). Para validar o cartão de crédito, faremos uma cobrança " +
  "temporária de R$ 1,23, estornada automaticamente em seguida. Se o " +
  "cartão for recusado, ele não será salvo e nada será cobrado.";
export const DEBIT_NOT_SUPPORTED_MESSAGE =
  "Cartão de débito não pode ser salvo nem usado no pagamento online. " +
  "Débito só no local, na maquininha da empresa. Online, use cartão " +
  "de crédito ou outro método aceito pela empresa (PIX ou boleto). " +
  "Nada foi cobrado nem salvo.";
/** Tipo declarado do cartão: ausente = crédito (contrato antigo). */
export function normalizeDeclaredCardType(value) {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!v || v === "credit" || v === "credit_card") return "credit";
  if (v === "debit" || v === "debit_card")
    throw new ChargeError(DEBIT_NOT_SUPPORTED_MESSAGE, 422, "debit_card_not_supported");
  throw new ChargeError("Tipo de cartão inválido. Só cartão de crédito pode ser salvo.", 400, "invalid_card_type");
}
export function cardValidationNotice() {
  return {
    amount_minor: CARD_VALIDATION_AMOUNT_MINOR,
    currency: "BRL",
    refunded_automatically: true,
    card_type: "credit",
    debit_supported: false,
    message: CARD_VALIDATION_NOTICE,
  };
}

export function validateExternalCustomerId(value) {
  const id = clean(value, 160);
  if (!id || !EXTERNAL_CUSTOMER_RE.test(id))
    throw new ChargeError("Cliente inválido.", 400, "invalid_external_customer");
  return id;
}

export function validateCardId(value) {
  const id = clean(value, 160);
  if (!id || !SAVED_CARD_RE.test(id))
    throw new ChargeError("Cartão salvo não encontrado.", 404, "saved_card_not_found");
  return id;
}

/** Pagador completo p/ cadastro de cliente Z2PAY (cust_). */
export function validatePayerForCustomer(payerIn) {
  const p = payerIn && typeof payerIn === "object" ? payerIn : {};
  const payer = {
    name: clean(p.name, 200),
    email: clean(p.email, 200)?.toLowerCase() ?? null,
    phone: clean(p.phone, 40),
    cpf_cnpj: clean(p.cpf_cnpj, 30)?.replace(/\D/g, "") || null,
  };
  if (!payer.name || !payer.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payer.email) ||
      ![11, 14].includes(payer.cpf_cnpj?.length ?? 0) ||
      (payer.phone ?? "").replace(/\D/g, "").length < 10)
    throw new ChargeError(
      "Para salvar o cartão, informe nome, e-mail, telefone e CPF/CNPJ do cliente.",
      422, "payer_incomplete_for_saved_card");
  return payer;
}

/** Corpo de POST /v1/customers/:externalId/cards {token, payer{...}}. */
export function validateAddCardInput(body) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  if (Object.keys(b).some((key) => /number|pan|cvv|cvc|expir|holder/i.test(key)))
    throw new ChargeError(
      "Envie apenas o token do cartão, nunca os dados do cartão.",
      400, "invalid_card");
  const token = clean(b.token, 300);
  if (!token || !CARD_TOKEN_RE.test(token))
    throw new ChargeError(
      "Token do cartão inválido. Gere um novo e tente de novo.",
      400, "invalid_card_token");
  return { token, card_type: normalizeDeclaredCardType(b.card_type),
    payer: validatePayerForCustomer(b.payer) };
}

/** Cliente Z2PAY (POST /customers): documento/e-mail únicos na conta. */
export function buildCustomerPayload(payer) {
  const document = payer.cpf_cnpj;
  const payload = {
    name: payer.name,
    email: payer.email,
    document,
    documentType: document.length === 11 ? "cpf" : "cnpj",
    type: document.length === 11 ? "individual" : "company",
  };
  payload.phone = payer.phone;
  return payload;
}

/**
 * Cartão Z2PAY -> forma mascarada do contrato Booking. Só bandeira,
 * últimos 4, titular e validade; firstDigits é descartado de propósito.
 */
export function maskSavedCard(card) {
  const c = card && typeof card === "object" ? card : {};
  const id = clean(c.id ?? c.cardId, 160);
  if (!id || !SAVED_CARD_RE.test(id)) return null;
  const last4Raw = String(c.lastDigits ?? c.last4 ?? "").replace(/\D/g, "");
  const month = Number.parseInt(c.expirationMonth ?? c.exp_month, 10);
  const year = Number.parseInt(c.expirationYear ?? c.exp_year, 10);
  const declared = String(c.card_type ?? c.cardType ?? c.type ?? "").trim().toLowerCase();
  return {
    id,
    // Só crédito é salvo/cobrado online; débito só aparece se o
    // provedor disser que é débito (aí ele não é usável online).
    card_type: declared === "debit" || declared === "debit_card" ? "debit" : "credit",
    brand: clean(c.brand, 40)?.toLowerCase() ?? null,
    last4: last4Raw.length === 4 ? last4Raw : null,
    holder_name: clean(c.holderName ?? c.holder_name, 200),
    exp_month: Number.isInteger(month) && month >= 1 && month <= 12 ? month : null,
    exp_year: Number.isInteger(year) && year >= 2000 && year <= 2100 ? year : null,
    status: clean(c.status, 40)?.toLowerCase() ?? "active",
  };
}

/**
 * Config pública do Tokenizer p/ o navegador do cliente (Booking):
 * company_id (comp_, público) + ambiente + base SEM /v1 (o SDK monta
 * o caminho). Sem Z2PAY_COMPANY_ID, erro claro em português — nunca
 * expõe a chave secreta da API.
 */
export function tokenizerConfig(productEnvironment, env = {}) {
  const companyId = clean(env.Z2PAY_COMPANY_ID, 160);
  if (!companyId)
    throw new ChargeError(
      "Pagamento com cartão indisponível no momento: a empresa de pagamento (Z2PAY_COMPANY_ID) ainda não foi configurada no Zailom Pay.",
      503, "tokenizer_not_configured");
  if (!/^comp_[A-Za-z0-9_-]{4,}$/.test(companyId))
    throw new ChargeError(
      "Pagamento com cartão indisponível no momento: a configuração do Tokenizer está inválida no Zailom Pay.",
      503, "tokenizer_not_configured");
  const environment = (env.Z2PAY_ENVIRONMENT ?? "sandbox").trim().toLowerCase();
  let base = null;
  try { base = new URL(env.Z2PAY_API_BASE_URL ?? ""); } catch { base = null; }
  const expectedHost = environment === "production"
    ? "api.z2pay.com" : environment === "sandbox" ? "api.sandbox.z2pay.com" : null;
  if (!base || !expectedHost || base.hostname !== expectedHost ||
      productEnvironment !== environment)
    throw new ChargeError(
      "Pagamento com cartão indisponível no momento. Tente novamente mais tarde.",
      503, "tokenizer_not_configured");
  return {
    company_id: companyId,
    environment,
    api_base_url: base.origin,
    // Aviso p/ a tela mostrar ANTES de salvar (sem cobrança surpresa).
    card_validation: cardValidationNotice(),
  };
}
