// Cartão salvo Z2PAY: Tokenizer tok_ uso único -> crd_ reutilizável.
// Sem banco/rede reais: pool e request do provedor são fakes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chargeRequestHash, validateChargeInput } from "../src/charges-core.js";
import {
  maskSavedCard, tokenizerConfig, validateAddCardInput,
} from "../src/saved-cards-core.js";
import { buildTransactionPayload, mapTransactionResponse } from "../src/z2pay-core.js";
import { getChargeProvider } from "../src/providers/charge-provider.js";
import { registerPaymentMethodRoutes } from "../src/payment-methods.js";

const payer = { name: "Cliente", email: "c@example.com", phone: "11999990000", cpf_cnpj: "529.982.247-25" };
const chargeBody = (card) => ({
  external_reference: "booking-123e4567-e89b-12d3-a456-426614174000",
  amount: 100, currency: "BRL", method: "CREDIT_CARD",
  payer, recipients: { company_pix_key: "empresa@example.com" },
  split: { autonomous_amount: 0, company_amount: 100, zailom_fee_amount: 0 },
  card,
});
const splitConfig = [{ recipientId: "rec_owner", value: 10000, valueType: "fixed", type: "sale", processingFee: true, liable: true }];
const z2Card = {
  id: "crd_abc123456789", customerId: "cust_abc123456789", brand: "visa",
  firstDigits: "411111", lastDigits: "1111", holderName: "CLIENTE",
  expirationMonth: "12", expirationYear: "2030", status: "active",
};

test("tokenizer-config: comp_ + base sem /v1; sem company, erro PT", () => {
  const env = {
    Z2PAY_COMPANY_ID: "comp_abc123", Z2PAY_ENVIRONMENT: "sandbox",
    Z2PAY_API_BASE_URL: "https://api.sandbox.z2pay.com/v1",
  };
  const cfg = tokenizerConfig("sandbox", env);
  assert.equal(cfg.company_id, "comp_abc123");
  assert.equal(cfg.api_base_url, "https://api.sandbox.z2pay.com");
  // Aviso de validação p/ a tela mostrar antes de salvar.
  assert.equal(cfg.card_validation.amount_minor, 123);
  assert.match(cfg.card_validation.message, /R\$ 1,23/);
  assert.match(cfg.card_validation.message, /estornada automaticamente/);
  assert.match(cfg.card_validation.message, /débito só no local, na maquininha/);
  assert.equal(cfg.card_validation.card_type, "credit");
  assert.equal(cfg.card_validation.debit_supported, false);
  assert.throws(() => tokenizerConfig("sandbox", { ...env, Z2PAY_COMPANY_ID: "" }),
    (e) => e.code === "tokenizer_not_configured" && e.status === 503 && /Z2PAY_COMPANY_ID/.test(e.message));
  assert.throws(() => tokenizerConfig("production", env),
    (e) => e.code === "tokenizer_not_configured");
});

test("máscara descarta firstDigits e nunca expõe PAN/CVV/token", () => {
  const masked = maskSavedCard(z2Card);
  assert.deepEqual(masked, {
    id: "crd_abc123456789", card_type: "credit", brand: "visa", last4: "1111",
    holder_name: "CLIENTE", exp_month: 12, exp_year: 2030, status: "active",
  });
  assert.ok(!JSON.stringify(masked).includes("411111"));
  assert.equal(maskSavedCard({ id: "tok_x" }), null);
});

test("add card valida tok_/pagador e recusa PAN/CVV", () => {
  const ok = validateAddCardInput({ token: "tok_abc123456789", payer });
  assert.equal(ok.payer.cpf_cnpj, "52998224725");
  assert.equal(ok.card_type, "credit"); // ausente = crédito (contrato antigo)
  assert.equal(validateAddCardInput({ token: "tok_abc123456789", card_type: "credit", payer }).card_type, "credit");
  assert.throws(() => validateAddCardInput({ token: "tok_abc123456789", card_type: "debit", payer }),
    (e) => e.code === "debit_card_not_supported" && e.status === 422 && /maquininha/.test(e.message));
  assert.throws(() => validateAddCardInput({ token: "4111111111111111", payer }),
    (e) => e.code === "invalid_card_token");
  assert.throws(() => validateAddCardInput({ token: "tok_abc123456789", cvv: "123", payer }),
    (e) => e.code === "invalid_card");
  assert.throws(() => validateAddCardInput({ token: "tok_abc123456789", payer: { name: "X" } }),
    (e) => e.code === "payer_incomplete_for_saved_card");
});

test("charge card: token xor card_id, save/card_id exigem dono, hash sem token", () => {
  const a = validateChargeInput(chargeBody(
    { token: "tok_aaaaaaaa1111", save: true, external_customer_id: "cliente-1" }));
  const b = validateChargeInput(chargeBody(
    { token: "tok_bbbbbbbb2222", save: true, external_customer_id: "cliente-1" }));
  // Retry com tok_ novo da mesma cobrança = replay, não conflito.
  assert.equal(chargeRequestHash(a), chargeRequestHash(b));
  assert.throws(() => validateChargeInput(chargeBody(
    { token: "tok_aaaaaaaa1111", card_id: "crd_abc123456789", external_customer_id: "c1" })),
    (e) => e.code === "invalid_card");
  assert.throws(() => validateChargeInput({ ...chargeBody(null), method: "DEBIT_CARD" }),
    (e) => e.code === "debit_card_not_supported" && /maquininha/.test(e.message));
  assert.throws(() => validateChargeInput(chargeBody(
    { token: "tok_aaaaaaaa1111", save: true, card_type: "debit", external_customer_id: "c1" })),
    (e) => e.code === "debit_card_not_supported");
  assert.equal(a.card.card_type, "credit");
  assert.throws(() => validateChargeInput(chargeBody({ card_id: "crd_abc123456789" })),
    (e) => e.code === "external_customer_required");
  assert.throws(() => validateChargeInput(chargeBody(
    { token: "tok_aaaaaaaa1111", save: true })),
    (e) => e.code === "external_customer_required");
  const pix = chargeBody({ token: "tok_aaaaaaaa1111" }); pix.method = "PIX";
  assert.throws(() => validateChargeInput(pix), (e) => e.code === "invalid_card_method");
});

test("payload Z2PAY: save=customerId+token, sem save=só token, salvo=creditCard.id", () => {
  const mapping = { provider_customer_id: "cust_abc123456789" };
  const save = buildTransactionPayload({
    input: validateChargeInput(chargeBody(
      { token: "tok_aaaaaaaa1111", save: true, external_customer_id: "cliente-1" })),
    splitConfig, chargeId: "chg-1", paymentCustomer: mapping,
  });
  assert.equal(save.customerId, "cust_abc123456789");
  assert.ok(!("customer" in save));
  assert.deepEqual(save.payments[0].creditCard, { token: "tok_aaaaaaaa1111" });
  assert.equal(save.payments[0].paymentMethod, "credit_card");

  const once = buildTransactionPayload({
    input: validateChargeInput(chargeBody(
      { token: "tok_aaaaaaaa1111", save: false, external_customer_id: "cliente-1" })),
    splitConfig, chargeId: "chg-1", paymentCustomer: mapping,
  });
  assert.ok(!("customerId" in once) && once.customer.document === "52998224725");

  const saved = buildTransactionPayload({
    input: validateChargeInput(chargeBody(
      { card_id: "crd_abc123456789", external_customer_id: "cliente-1" })),
    splitConfig, chargeId: "chg-1", paymentCustomer: mapping,
  });
  assert.equal(saved.customerId, "cust_abc123456789");
  assert.deepEqual(saved.payments[0].creditCard, { id: "crd_abc123456789" });

  assert.throws(() => buildTransactionPayload({
    input: validateChargeInput(chargeBody(
      { card_id: "crd_abc123456789", external_customer_id: "cliente-1" })),
    splitConfig, chargeId: "chg-1", paymentCustomer: null,
  }), (e) => e.code === "saved_card_not_found");
});

test("resposta da transação devolve saved_card mascarado", () => {
  const mapped = mapTransactionResponse({
    id: "txn_abc", status: "paid",
    payments: [{ id: "pay_abc", cardId: z2Card.id, card: z2Card }],
  });
  assert.equal(mapped.savedCard.last4, "1111");
  assert.ok(!JSON.stringify(mapped).includes("411111"));
});

test("provider z2pay repassa creditCard.id e busca máscara pelo cardId", async () => {
  const calls = [];
  const request = async (args) => {
    calls.push(args);
    if (args.path === "/recipients/owner")
      return { data: { id: "rec_owner", status: "active" } };
    if (args.path === "/transactions")
      return { data: { id: "txn_abc", status: "paid",
        payments: [{ id: "pay_abc", cardId: z2Card.id }] } };
    if (args.path.endsWith(`/cards/${z2Card.id}`)) return { data: z2Card };
    throw new Error(`inesperado ${args.path}`);
  };
  const provider = getChargeProvider(
    { ZAILOM_PAY_CHARGE_PROVIDER: "z2pay" }, { request });
  const input = validateChargeInput(chargeBody(
    { card_id: z2Card.id, external_customer_id: "cliente-1" }));
  input.splitMinor = { company: 0, autonomous: 0, zailom_fee: 10000 };
  const created = await provider.createCharge({
    chargeId: "chg-1", input, recipients: {},
    paymentCustomer: { provider_customer_id: "cust_abc123456789" },
  });
  const txn = calls.find((c) => c.path === "/transactions");
  assert.deepEqual(txn.body.payments[0].creditCard, { id: z2Card.id });
  assert.equal(txn.body.customerId, "cust_abc123456789");
  assert.equal(created.savedCard.last4, "1111");
  assert.equal(created.providerStatus, "paid");
});

// --- Rotas com pool/request fakes ---
function fakeHarness() {
  const handlers = new Map();
  const app = {
    get: (path, fn) => handlers.set(`GET ${path}`, fn),
    post: (path, fn) => handlers.set(`POST ${path}`, fn),
    delete: (path, fn) => handlers.set(`DELETE ${path}`, fn),
  };
  const state = { mapping: null, cards: new Map(), calls: [], providerCards: [], txnStatus: "paid", refundStatus: "refunded" };
  const pool = {
    async query(sql, params = []) {
      if (sql.includes("zp_product_api_keys")) {
        if (sql.startsWith("\n    select") || sql.includes("select k.id"))
          return { rowCount: 1, rows: [{
            id: "key-1", environment: "sandbox",
            scopes: ["payments:read", "payments:write"], status: "active",
            expires_at: null, product_id: "prod-1", product_code: "booking",
          }] };
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("from public.zp_payment_customers") && sql.includes("external_customer_id=$3"))
        return state.mapping && state.mapping.external_customer_id === params[2]
          ? { rowCount: 1, rows: [state.mapping] } : { rowCount: 0, rows: [] };
      if (sql.includes("from public.zp_payment_customers") && sql.includes("provider_customer_id=$3"))
        return { rowCount: 0, rows: [] };
      if (sql.includes("insert into public.zp_payment_customers")) {
        state.mapping = {
          id: "map-1", product_id: params[0], environment: params[1],
          external_customer_id: params[2], provider_customer_id: params[3],
          payer_document_hash: params[4], payer_email_hash: params[5],
        };
        return { rowCount: 1, rows: [state.mapping] };
      }
      if (sql.includes("insert into public.zp_saved_cards")) {
        state.cards.set(params[5], {
          provider_card_id: params[5], brand: params[6], last4: params[7],
          holder_name: params[8], exp_month: params[9], exp_year: params[10],
          status: params[11], card_type: params[12], external_customer_id: params[3],
        });
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes("from public.zp_saved_cards")) {
        const card = state.cards.get(params[3]);
        return card && card.external_customer_id === params[2]
          ? { rowCount: 1, rows: [card] } : { rowCount: 0, rows: [] };
      }
      throw new Error(`SQL inesperado: ${sql.slice(0, 80)}`);
    },
  };
  const request = async (args) => {
    state.calls.push(args);
    if (args.method === "GET" && args.path.startsWith("/customers?document="))
      return { data: { data: [] } };
    if (args.method === "POST" && args.path === "/customers")
      return { data: { id: "cust_abc123456789" } };
    if (args.method === "POST" && args.path === "/transactions") {
      if (!state.providerCards.some((c) => c.id === z2Card.id))
        state.providerCards.push(z2Card);
      return { data: { id: "txn_validation1", status: state.txnStatus,
        payments: [{ id: "pay_v1", status: state.txnStatus, cardId: z2Card.id, card: z2Card }] } };
    }
    if (args.method === "POST" && args.path.endsWith("/refund"))
      return { data: { refunds: [{ id: "rfd_1", status: state.refundStatus }] } };
    if (args.method === "GET" && args.path.includes("/cards?"))
      return { data: { data: state.providerCards, pagination: { totalPages: 1 } } };
    if (args.method === "GET" && args.path.endsWith(`/cards/${z2Card.id}`))
      return { data: z2Card };
    if (args.method === "DELETE" && args.path.endsWith(`/cards/${z2Card.id}`)) {
      state.providerCards = state.providerCards.filter((c) => c.id !== z2Card.id);
      return { data: { ...z2Card, status: "disabled" } };
    }
    const error = new Error("not found"); error.status = 404; throw error;
  };
  const env = {
    Z2PAY_ENABLED: "true", Z2PAY_ENVIRONMENT: "sandbox",
    Z2PAY_API_BASE_URL: "https://api.sandbox.z2pay.com/v1",
    Z2PAY_API_KEY: "test-key", Z2PAY_COMPANY_ID: "comp_abc123",
    ZAILOM_PAY_CHARGE_PROVIDER: "z2pay",
  };
  const call = async (key, { params = {}, body = {} } = {}) => {
    const reply = {
      status: 200, payload: null,
      code(c) { this.status = c; return this; },
      send(p) { this.payload = p; return p; },
    };
    const req = {
      params, body, headers: { authorization: `Bearer zpk_test_${"a".repeat(40)}` },
      log: { warn() {}, error() {} },
    };
    const result = await handlers.get(key)(req, reply);
    return { status: reply.status, payload: reply.payload ?? result };
  };
  return { app, pool, request, env, state, call };
}

test("rotas: config, add/list/delete mascarados e dono validado", async () => {
  const h = fakeHarness();
  await registerPaymentMethodRoutes(h.app, h.pool, { request: h.request, env: h.env });

  const config = await h.call("GET /v1/payment-methods/tokenizer-config");
  assert.equal(config.payload.company_id, "comp_abc123");
  assert.equal(config.payload.api_base_url, "https://api.sandbox.z2pay.com");

  const empty = await h.call("GET /v1/customers/:externalId/cards",
    { params: { externalId: "cliente-1" } });
  assert.deepEqual(empty.payload, { cards: [] });

  const added = await h.call("POST /v1/customers/:externalId/cards", {
    params: { externalId: "cliente-1" },
    body: { token: "tok_aaaaaaaa1111", payer },
  });
  assert.equal(added.status, 201);
  assert.equal(added.payload.cards[0].last4, "1111");
  assert.equal(added.payload.card.card_type, "credit");
  assert.equal(h.state.cards.get(z2Card.id).card_type, "credit"); // persistido
  assert.equal(added.payload.validation.amount_minor, 123);
  assert.equal(added.payload.validation.refunded, true);
  assert.ok(!JSON.stringify(added.payload).includes("411111"));
  assert.ok(!JSON.stringify(added.payload).includes("tok_"));
  // Validação real: transação R$1,23 crédito customerId+token, sem
  // split, + estorno automático. Nada de salvar sem gateway.
  const txn = h.state.calls.find((c) => c.method === "POST" && c.path === "/transactions");
  assert.equal(txn.body.customerId, "cust_abc123456789");
  assert.equal(txn.body.payments[0].paymentMethod, "credit_card");
  assert.equal(txn.body.payments[0].amount, 123);
  assert.deepEqual(txn.body.payments[0].creditCard, { token: "tok_aaaaaaaa1111" });
  assert.ok(!("split" in txn.body.payments[0]));
  assert.ok(!txn.idempotencyKey.includes("tok_"));
  const refund = h.state.calls.find((c) => c.path.endsWith("/refund"));
  assert.match(refund.body.reason, /validação de cartão/);
  assert.ok(!h.state.calls.some((c) => c.method === "POST" && c.path.endsWith("/cards")));

  const listed = await h.call("GET /v1/customers/:externalId/cards",
    { params: { externalId: "cliente-1" } });
  assert.equal(listed.payload.cards.length, 1);
  assert.equal(listed.payload.cards[0].card_type, "credit");

  // Cartão de outro cliente: 404, sem revelar o dono.
  const other = await h.call("DELETE /v1/customers/:externalId/cards/:cardId",
    { params: { externalId: "cliente-2", cardId: z2Card.id } });
  assert.equal(other.status, 404);
  assert.equal(other.payload.error.code, "saved_card_not_found");

  const removed = await h.call("DELETE /v1/customers/:externalId/cards/:cardId",
    { params: { externalId: "cliente-1", cardId: z2Card.id } });
  assert.equal(removed.payload.deleted, true);
  assert.equal(removed.payload.card.status, "disabled");
  const again = await h.call("DELETE /v1/customers/:externalId/cards/:cardId",
    { params: { externalId: "cliente-1", cardId: z2Card.id } });
  assert.equal(again.payload.deleted, true); // idempotente
});

test("hash do documento no mapping, nunca o documento cru", async () => {
  const h = fakeHarness();
  await registerPaymentMethodRoutes(h.app, h.pool, { request: h.request, env: h.env });
  await h.call("POST /v1/customers/:externalId/cards", {
    params: { externalId: "cliente-1" },
    body: { token: "tok_aaaaaaaa1111", payer },
  });
  assert.equal(h.state.mapping.payer_document_hash,
    createHash("sha256").update("52998224725").digest("hex"));
});


test("validação recusada: erro específico, crd_ novo desativado, nada salvo", async () => {
  const h = fakeHarness();
  h.state.txnStatus = "refused";
  await registerPaymentMethodRoutes(h.app, h.pool, { request: h.request, env: h.env });
  const added = await h.call("POST /v1/customers/:externalId/cards", {
    params: { externalId: "cliente-1" },
    body: { token: "tok_aaaaaaaa1111", payer },
  });
  assert.equal(added.status, 422);
  assert.equal(added.payload.error.code, "card_validation_refused");
  assert.match(added.payload.error.message, /não foi salvo/);
  assert.match(added.payload.error.message, /Nada foi cobrado/);
  assert.ok(h.state.calls.some((c) => c.method === "DELETE" && c.path.endsWith(`/cards/${z2Card.id}`)));
  assert.equal(h.state.providerCards.length, 0);
  assert.equal(h.state.cards.size, 0); // cache local também não salva
  assert.ok(!h.state.calls.some((c) => c.path.endsWith("/refund")));
});

test("validação recusada de cartão já salvo: pré-existente não é apagado", async () => {
  const h = fakeHarness();
  h.state.txnStatus = "refused";
  h.state.providerCards = [z2Card];
  await registerPaymentMethodRoutes(h.app, h.pool, { request: h.request, env: h.env });
  const added = await h.call("POST /v1/customers/:externalId/cards", {
    params: { externalId: "cliente-1" },
    body: { token: "tok_aaaaaaaa1111", payer },
  });
  assert.equal(added.status, 422);
  assert.ok(!h.state.calls.some((c) => c.method === "DELETE"));
  assert.equal(h.state.providerCards.length, 1);
});

test("estorno não confirmado: erro específico e cartão válido gravado", async () => {
  const h = fakeHarness();
  h.state.refundStatus = "failed";
  await registerPaymentMethodRoutes(h.app, h.pool, { request: h.request, env: h.env });
  const added = await h.call("POST /v1/customers/:externalId/cards", {
    params: { externalId: "cliente-1" },
    body: { token: "tok_aaaaaaaa1111", payer },
  });
  assert.equal(added.status, 502);
  assert.equal(added.payload.error.code, "card_validation_refund_failed");
  assert.match(added.payload.error.message, /Não cadastre o cartão de novo/);
  assert.equal(h.state.cards.size, 1);
});
