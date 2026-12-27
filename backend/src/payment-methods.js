// Zailom Pay — cartão salvo Z2PAY no contrato com o Booking:
//   GET    /v1/payment-methods/tokenizer-config
//   POST   /v1/customers/:externalId/cards          {token, payer{...}}
//   GET    /v1/customers/:externalId/cards
//   DELETE /v1/customers/:externalId/cards/:cardId
// O externalId é o cliente no Booking; o cust_/crd_ da Z2PAY fica no
// mapping (migration 020), escopado por produto+ambiente. Respostas
// sempre mascaradas; tok_ de uso único nunca é gravado nem logado.
//
// Salvar valida de verdade: POST /customers/:id/cards da Z2PAY NÃO
// passa pelo gateway (cartão inválido salvaria igual) e não há
// pré-autorização/captura documentada. Então salvar = transação de
// crédito de R$ 1,23 com customerId+token (materializa o crd_) +
// estorno automático imediato, como a Z2PAY valida cartão novo em
// assinatura. Recusado: o crd_ nasce antes da autorização, então ele
// é desativado na hora e nada fica salvo. Só crédito: a Z2PAY não
// documenta débito tokenizado/salvo (paymentMethod só credit_card).
import { createHash } from "node:crypto";
import { authenticateProductApiKey } from "./integrations.js";
import { ChargeError } from "./charges-core.js";
import {
  buildCustomerPayload, CARD_VALIDATION_AMOUNT_MINOR, cardValidationNotice,
  DEBIT_NOT_SUPPORTED_MESSAGE,
  maskSavedCard, tokenizerConfig,
  validateAddCardInput, validateCardId, validateExternalCustomerId,
  validatePayerForCustomer,
} from "./saved-cards-core.js";
import { z2payEnvironmentDecision } from "./z2pay-core.js";
import { z2payRequest } from "./providers/z2pay.js";

const sha = (v) => createHash("sha256").update(v).digest("hex");
const notReady = () => new ChargeError(
  "Pagamento com cartão indisponível no momento. Tente novamente mais tarde.",
  503, "saved_card_provider_not_ready");
const cardNotFound = () => new ChargeError(
  "Cartão salvo não encontrado para este cliente.", 404, "saved_card_not_found");

function assertZ2PayUsable(product, env = process.env) {
  if (!z2payEnvironmentDecision(product.environment, env).ok) throw notReady();
}

/** Erro do provedor -> erro claro, sem ecoar corpo/token. */
function providerError(error, fallbackCode = "saved_card_provider_error") {
  if (error instanceof ChargeError) return error;
  if (error?.status === 404) return cardNotFound();
  if (error?.status === 400)
    return new ChargeError(
      "O cartão não foi aceito. Confira os dados e tente novamente.",
      422, "card_refused_by_provider");
  if (error?.status === 409)
    return new ChargeError(
      "Este cartão ou cliente já está cadastrado com dados diferentes.",
      409, "saved_card_conflict");
  return new ChargeError(
    "Pagamento com cartão indisponível no momento. Tente novamente mais tarde.",
    502, fallbackCode);
}

const CUSTOMER_COLUMNS = `id, product_id, environment, external_customer_id,
  provider_customer_id, payer_document_hash, payer_email_hash`;

async function findCustomerMapping(pool, product, externalCustomerId) {
  const result = await pool.query(
    `select ${CUSTOMER_COLUMNS} from public.zp_payment_customers
      where product_id=$1 and environment=$2 and external_customer_id=$3`,
    [product.id, product.environment, externalCustomerId]);
  return result.rows[0] ?? null;
}

async function saveCustomerMapping(pool, product, externalCustomerId, providerCustomerId, payer) {
  const result = await pool.query(
    `insert into public.zp_payment_customers
       (product_id, environment, external_customer_id, provider_code,
        provider_customer_id, payer_document_hash, payer_email_hash)
     values ($1,$2,$3,'z2pay',$4,$5,$6)
     on conflict (product_id, environment, external_customer_id)
       do update set updated_at=now()
     returning ${CUSTOMER_COLUMNS}`,
    [product.id, product.environment, externalCustomerId, providerCustomerId,
     payer ? sha(payer.cpf_cnpj) : null, payer ? sha(payer.email) : null]);
  const row = result.rows[0];
  if (row.provider_customer_id !== providerCustomerId)
    throw new ChargeError(
      "Este cliente já está vinculado a outro cadastro de pagamento.",
      409, "payment_customer_conflict");
  return row;
}

/**
 * Garante o cust_ Z2PAY do cliente do Booking. Reaproveita cadastro
 * existente pelo documento (único na conta Z2PAY); documento divergente
 * do mapping é conflito ANTES de gastar o tok_ de uso único.
 */
export async function ensurePaymentCustomer(pool, product, externalCustomerId, payerIn, deps = {}) {
  const request = deps.request ?? ((args) => z2payRequest(args));
  const payer = validatePayerForCustomer(payerIn);
  const existing = await findCustomerMapping(pool, product, externalCustomerId);
  if (existing) {
    if (existing.payer_document_hash && existing.payer_document_hash !== sha(payer.cpf_cnpj))
      throw new ChargeError(
        "Os dados deste cliente divergem do cadastro de pagamento já salvo.",
        409, "payment_customer_conflict");
    return existing;
  }
  // Já existe cust_ com este documento (ex.: cobrança anterior)? Reusa,
  // desde que não esteja vinculado a outro cliente do Booking.
  let providerCustomerId = null;
  try {
    const found = await request({
      method: "GET",
      path: `/customers?document=${encodeURIComponent(payer.cpf_cnpj)}&limit=1`,
    });
    const list = found.data?.data ?? found.data?.customers ?? [];
    const match = Array.isArray(list) ? list.find((c) =>
      typeof c?.id === "string" && c.id.startsWith("cust_") &&
      String(c.document ?? "").replace(/\D/g, "") === payer.cpf_cnpj) : null;
    if (match) providerCustomerId = match.id;
  } catch { /* busca é otimização; criação abaixo decide */ }
  if (!providerCustomerId) {
    try {
      const created = await request({
        method: "POST", path: "/customers",
        body: buildCustomerPayload(payer),
        idempotencyKey: `customer:${product.id}:${product.environment}:${externalCustomerId}`,
      });
      const customer = created.data?.data ?? created.data;
      if (typeof customer?.id !== "string" || !customer.id.startsWith("cust_"))
        throw notReady();
      providerCustomerId = customer.id;
    } catch (error) {
      if (error?.status !== 409) throw providerError(error);
      // Corrida/duplicidade documento-e-mail: relê pelo documento.
      const found = await request({
        method: "GET",
        path: `/customers?document=${encodeURIComponent(payer.cpf_cnpj)}&limit=1`,
      }).catch(() => null);
      const list = found?.data?.data ?? [];
      const match = Array.isArray(list) ? list.find((c) =>
        typeof c?.id === "string" && c.id.startsWith("cust_") &&
        String(c.document ?? "").replace(/\D/g, "") === payer.cpf_cnpj) : null;
      if (!match)
        throw new ChargeError(
          "Este e-mail ou documento já está cadastrado para outro cliente de pagamento.",
          409, "payment_customer_conflict");
      providerCustomerId = match.id;
    }
  }
  const taken = await pool.query(
    `select external_customer_id from public.zp_payment_customers
      where product_id=$1 and environment=$2 and provider_customer_id=$3
        and external_customer_id<>$4`,
    [product.id, product.environment, providerCustomerId, externalCustomerId]);
  if (taken.rowCount)
    throw new ChargeError(
      "Este documento já está vinculado a outro cliente.", 409, "payment_customer_conflict");
  try {
    return await saveCustomerMapping(pool, product, externalCustomerId, providerCustomerId, payer);
  } catch (error) {
    if (error?.code === "23505") { // corrida: o mapping que venceu vale
      const winner = await findCustomerMapping(pool, product, externalCustomerId);
      if (winner) return winner;
    }
    throw error;
  }
}

/** Grava/atualiza o cartão mascarado no cache (dono validado). */
export async function recordSavedCard(pool, product, mapping, masked) {
  if (!masked) return null;
  await pool.query(
    `insert into public.zp_saved_cards
       (payment_customer_id, product_id, environment, external_customer_id,
        provider_customer_id, provider_card_id, brand, last4, holder_name,
        exp_month, exp_year, status, card_type)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     on conflict (product_id, environment, provider_card_id)
       do update set brand=excluded.brand, last4=excluded.last4,
         holder_name=excluded.holder_name, exp_month=excluded.exp_month,
         exp_year=excluded.exp_year, status=excluded.status,
         card_type=excluded.card_type, updated_at=now()`,
    [mapping.id, product.id, product.environment, mapping.external_customer_id,
     mapping.provider_customer_id, masked.id, masked.brand, masked.last4,
     masked.holder_name, masked.exp_month, masked.exp_year,
     masked.status === "disabled" ? "disabled" : "active",
     masked.card_type === "debit" ? "debit" : "credit"]);
  return masked;
}

function cachedCard(row) {
  return {
    id: row.provider_card_id, card_type: row.card_type === "debit" ? "debit" : "credit",
    brand: row.brand, last4: row.last4,
    holder_name: row.holder_name, exp_month: row.exp_month,
    exp_year: row.exp_year, status: row.status,
  };
}

/**
 * Valida que o crd_ pertence ao cliente (mapping + provedor). Cartão de
 * outro cliente é 404, sem revelar de quem é.
 */
export async function validateSavedCardOwnership(pool, product, externalCustomerId, cardId, deps = {}) {
  const request = deps.request ?? ((args) => z2payRequest(args));
  const mapping = await findCustomerMapping(pool, product, externalCustomerId);
  if (!mapping) throw cardNotFound();
  const cached = await pool.query(
    `select * from public.zp_saved_cards
      where product_id=$1 and environment=$2 and external_customer_id=$3
        and provider_card_id=$4`,
    [product.id, product.environment, externalCustomerId, cardId]);
  if (cached.rowCount && cached.rows[0].status !== "active") throw cardNotFound();
  let masked = cached.rowCount ? cachedCard(cached.rows[0]) : null;
  try {
    const found = await request({
      method: "GET",
      path: `/customers/${encodeURIComponent(mapping.provider_customer_id)}/cards/${encodeURIComponent(cardId)}`,
    });
    const card = found.data?.data ?? found.data;
    if (card?.customerId && card.customerId !== mapping.provider_customer_id)
      throw cardNotFound();
    masked = maskSavedCard(card) ?? masked;
    if (!masked || masked.status === "disabled") throw cardNotFound();
    if (masked.card_type === "debit")
      throw new ChargeError(DEBIT_NOT_SUPPORTED_MESSAGE, 422, "debit_card_not_supported");
    await recordSavedCard(pool, product, mapping, masked);
  } catch (error) {
    if (error instanceof ChargeError) throw error;
    if (error?.status === 404) throw cardNotFound();
    if (!masked) throw providerError(error);
    // Cache ativo do dono vale se o provedor oscilar; a cobrança em si
    // continua sendo validada pela Z2PAY.
  }
  return { mapping, card: masked };
}

async function listProviderCards(request, providerCustomerId) {
  const cards = [];
  for (let page = 1; page <= 10; page += 1) {
    const response = await request({
      method: "GET",
      path: `/customers/${encodeURIComponent(providerCustomerId)}/cards?page=${page}&limit=100`,
    });
    const list = response.data?.data ?? response.data?.cards ?? [];
    if (!Array.isArray(list)) break;
    for (const item of list) {
      const masked = maskSavedCard(item);
      if (masked && masked.status !== "disabled") cards.push(masked);
    }
    const totalPages = response.data?.pagination?.totalPages;
    if (!Number.isInteger(totalPages) || page >= totalPages) break;
  }
  return cards;
}

/** IDs dos cartões já salvos do cliente (p/ não apagar pré-existente). */
export async function listSavedCardIds(request, providerCustomerId) {
  const cards = await listProviderCards(request, providerCustomerId);
  return new Set(cards.map((c) => c.id));
}

/**
 * Desativa um crd_ recém-materializado que NÃO foi validado (recusa).
 * Cartão que já existia antes não é tocado. Best-effort com retorno:
 * false = não conseguiu desativar (quem chama avisa, não finge).
 */
export async function discardUnvalidatedCard(request, providerCustomerId, cardId, priorIds) {
  if (!cardId || priorIds?.has(cardId)) return true;
  try {
    await request({
      method: "DELETE",
      path: `/customers/${encodeURIComponent(providerCustomerId)}/cards/${encodeURIComponent(cardId)}`,
      idempotencyKey: `card-validation-discard:${cardId}`,
    });
    return true;
  } catch (error) {
    return error?.status === 404;
  }
}

const validationRefused = () => new ChargeError(
  "O cartão foi recusado na validação de R$ 1,23 e não foi salvo. " +
  "Nada foi cobrado. Confira os dados, o limite e tente outro cartão de crédito.",
  422, "card_validation_refused");

/**
 * Valida e salva: transação R$ 1,23 (customerId+token) -> aprovado =
 * estorno automático + cartão salvo; recusado = desativa o crd_ novo
 * e erro específico, sem salvar. Sem split: o valor cai no titular e
 * volta integral no estorno (taxa do provedor, se houver, é da conta).
 */
async function validateAndSaveCard(request, mapping, externalId, token) {
  let priorIds;
  try {
    priorIds = await listSavedCardIds(request, mapping.provider_customer_id);
  } catch {
    // Sem saber o que já existia, não gastar o tok_ nem arriscar
    // apagar cartão antigo numa recusa.
    throw new ChargeError(
      "Não foi possível validar o cartão agora. Nada foi cobrado nem salvo; tente novamente em instantes.",
      502, "card_validation_unavailable");
  }
  const key = sha(`${externalId}:${token}`).slice(0, 48);
  let txn;
  try {
    const created = await request({
      method: "POST", path: "/transactions",
      body: {
        referenceCode: `card-validation-${key.slice(0, 32)}`,
        customerId: mapping.provider_customer_id,
        additionalInfo: { purpose: "card_validation", product: "booking" },
        items: [{
          description: "Validação de cartão (estornada automaticamente)",
          quantity: 1, amount: CARD_VALIDATION_AMOUNT_MINOR,
        }],
        payments: [{
          paymentMethod: "credit_card",
          amount: CARD_VALIDATION_AMOUNT_MINOR,
          installments: 1,
          creditCard: { token },
        }],
      },
      idempotencyKey: `card-validation:${key}`,
    });
    txn = created.data?.data ?? created.data;
  } catch (error) {
    if (error?.status === 400) throw validationRefused();
    throw new ChargeError(
      "Não foi possível validar o cartão agora. Nada foi salvo; se aparecer R$ 1,23 na fatura, ele será estornado. Tente novamente em instantes.",
      502, "card_validation_unavailable");
  }
  const payment = Array.isArray(txn?.payments) ? txn.payments[0] ?? {} : {};
  let masked = maskSavedCard(payment.card ?? (payment.cardId ? { id: payment.cardId } : null));
  const status = String(txn?.status ?? payment.status ?? "").toLowerCase();

  if (status !== "paid") {
    // Recusado/falho/inconclusivo: crd_ novo não fica salvo.
    const discarded = await discardUnvalidatedCard(
      request, mapping.provider_customer_id, masked?.id, priorIds);
    if (["refused", "failed", "canceled", "cancelled"].includes(status))
      throw validationRefused();
    throw new ChargeError(
      discarded
        ? "A validação do cartão ficou inconclusiva e ele não foi salvo. Se aparecer R$ 1,23 na fatura, ele será estornado automaticamente."
        : "A validação do cartão ficou inconclusiva. Confira sua carteira de cartões antes de tentar de novo; se aparecer R$ 1,23 na fatura, ele será estornado automaticamente.",
      502, "card_validation_inconclusive");
  }

  // Aprovado: estorno automático imediato (auto-approve é o padrão da
  // conta; sem ele o estorno fica pendente e isso vai na resposta).
  let refunded = false, refundPending = false;
  try {
    const refund = await request({
      method: "POST",
      path: `/transactions/${encodeURIComponent(txn.id)}/refund`,
      body: { reason: "Estorno automático da validação de cartão" },
      idempotencyKey: `card-validation-refund:${key}`,
    });
    const refunds = refund.data?.refunds ?? refund.data?.data?.refunds ?? [];
    const statuses = refunds.map((r) => String(r?.status ?? "").toLowerCase()).filter(Boolean);
    refunded = statuses.length > 0 && statuses.every((st) => st === "refunded");
    refundPending = !refunded && statuses.some((st) => ["pending", "processing", "approved"].includes(st));
    if (!refunded && !refundPending) throw new Error("refund_failed");
  } catch {
    // Cartão é válido e fica salvo, mas o dinheiro não voltou ainda:
    // erro específico em vez de fingir sucesso (não repetir o cadastro).
    const error = new ChargeError(
      "O cartão foi validado e salvo, mas o estorno dos R$ 1,23 não foi confirmado agora. " +
      "Não cadastre o cartão de novo; se o valor não voltar, fale com o suporte.",
      502, "card_validation_refund_failed");
    error.validatedCard = masked;
    throw error;
  }
  if (masked && !masked.last4) {
    try {
      const found = await request({
        method: "GET",
        path: `/customers/${encodeURIComponent(mapping.provider_customer_id)}/cards/${encodeURIComponent(masked.id)}`,
      });
      masked = maskSavedCard(found.data?.data ?? found.data) ?? masked;
    } catch { /* id já permite listar depois */ }
  }
  if (!masked) throw notReady();
  return {
    masked,
    validation: {
      ...cardValidationNotice(),
      refunded, refund_pending: refundPending,
      message: refunded
        ? "Cartão validado com cobrança temporária de R$ 1,23, já estornada automaticamente."
        : "Cartão validado com cobrança temporária de R$ 1,23; o estorno automático está em processamento.",
    },
  };
}

export async function registerPaymentMethodRoutes(app, pool, deps = {}) {
  const request = deps.request ?? ((args) => z2payRequest(args));
  const env = deps.env ?? process.env;
  const sendError = (reply, error) => error instanceof ChargeError
    ? reply.code(error.status).send({ error: { code: error.code, message: error.message } })
    : (() => { throw error; })();

  app.get("/v1/payment-methods/tokenizer-config", async (req, reply) => {
    const product = await authenticateProductApiKey(pool, req, reply, "payments:read", "contract");
    if (!product) return;
    try {
      return tokenizerConfig(product.environment, env);
    } catch (error) { return sendError(reply, error); }
  });

  app.post("/v1/customers/:externalId/cards", async (req, reply) => {
    const product = await authenticateProductApiKey(pool, req, reply, "payments:write", "contract");
    if (!product) return;
    try {
      assertZ2PayUsable(product, env);
      const externalId = validateExternalCustomerId(req.params.externalId);
      const { token, payer } = validateAddCardInput(req.body ?? {});
      // card_type já validado: débito recusa aqui, antes de gastar o
      // token; o que salva é sempre crédito (persistido/devolvido).
      const mapping = await ensurePaymentCustomer(pool, product, externalId, payer, { request });
      let result;
      try {
        result = await validateAndSaveCard(request, mapping, externalId, token);
      } catch (error) {
        // Validado mas estorno não confirmado: grava o cartão (ele é
        // válido) e devolve o erro específico, sem cobrança surpresa.
        if (error?.code === "card_validation_refund_failed" && error.validatedCard)
          await recordSavedCard(pool, product, mapping, error.validatedCard).catch(() => {});
        throw error;
      }
      await recordSavedCard(pool, product, mapping, result.masked);
      return reply.code(201).send({
        card: result.masked, cards: [result.masked], validation: result.validation,
      });
    } catch (error) { return sendError(reply, error); }
  });

  app.get("/v1/customers/:externalId/cards", async (req, reply) => {
    const product = await authenticateProductApiKey(pool, req, reply, "payments:read", "contract");
    if (!product) return;
    try {
      const externalId = validateExternalCustomerId(req.params.externalId);
      const mapping = await findCustomerMapping(pool, product, externalId);
      if (!mapping) return { cards: [] };
      assertZ2PayUsable(product, env);
      let cards;
      try {
        cards = await listProviderCards(request, mapping.provider_customer_id);
      } catch (error) { throw providerError(error); }
      for (const card of cards) await recordSavedCard(pool, product, mapping, card);
      return { cards };
    } catch (error) { return sendError(reply, error); }
  });

  app.delete("/v1/customers/:externalId/cards/:cardId", async (req, reply) => {
    const product = await authenticateProductApiKey(pool, req, reply, "payments:write", "contract");
    if (!product) return;
    try {
      const externalId = validateExternalCustomerId(req.params.externalId);
      const cardId = validateCardId(req.params.cardId);
      const mapping = await findCustomerMapping(pool, product, externalId);
      if (!mapping) throw cardNotFound();
      const cached = await pool.query(
        `select * from public.zp_saved_cards
          where product_id=$1 and environment=$2 and external_customer_id=$3
            and provider_card_id=$4`,
        [product.id, product.environment, externalId, cardId]);
      if (cached.rowCount && cached.rows[0].status === "disabled")
        return { deleted: true, card: cachedCard(cached.rows[0]) };
      assertZ2PayUsable(product, env);
      const { card } = await validateSavedCardOwnership(pool, product, externalId, cardId, { request });
      let disabled = { ...card, status: "disabled" };
      try {
        const removed = await request({
          method: "DELETE",
          path: `/customers/${encodeURIComponent(mapping.provider_customer_id)}/cards/${encodeURIComponent(cardId)}`,
          idempotencyKey: `card-delete:${product.id}:${externalId}:${cardId}`,
        });
        disabled = maskSavedCard(removed.data?.data ?? removed.data) ?? disabled;
        disabled = { ...disabled, status: "disabled" };
      } catch (error) {
        if (error?.status !== 404) throw providerError(error);
      }
      await recordSavedCard(pool, product, mapping, disabled);
      return { deleted: true, card: disabled };
    } catch (error) { return sendError(reply, error); }
  });
}
