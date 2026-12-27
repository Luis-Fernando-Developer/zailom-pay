// Estorno integral do cancelamento pago online: classificação do
// provedor, idempotência do pedido, webhook refund.*, retenção do
// saldo e mensagens em português. Sem banco/rede real.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  classifyProviderRefunds, extractProviderRefunds, publicRefund,
  refundMessage, refundRequestHash, validateRefundInput,
} from "../src/refunds-core.js";
import { getChargeProvider } from "../src/providers/charge-provider.js";
import {
  computeRecipientBalance, mapZ2PayWebhookEvent,
} from "../src/z2pay-core.js";

const z2payEnv = {
  ZAILOM_PAY_CHARGE_PROVIDER: "z2pay", Z2PAY_ENABLED: "true",
  Z2PAY_ENVIRONMENT: "sandbox", Z2PAY_API_KEY: "k",
  Z2PAY_API_BASE_URL: "https://api.sandbox.z2pay.com/v1",
};
const charge = { id: "chg-1", provider_charge_id: "txn_1", amount_minor: "10000" };

test("pedido: IDs alternativos, chave estável e valor integral", () => {
  const input = validateRefundInput(
    { payment_id: "pay_1", reason: "Cliente cancelou", amount: 100 },
    "cancelamento-booking-123");
  assert.equal(input.refs.payment_id, "pay_1");
  assert.equal(input.idempotencyKey, "cancelamento-booking-123");
  assert.equal(input.amountMinor, 10000);
  assert.equal(validateRefundInput({}, null).reason,
    "Cancelamento do agendamento pago online");
  assert.equal(validateRefundInput({}, null).idempotencyKey, null);
  assert.throws(() => validateRefundInput({}, "curta"),
    (e) => e.code === "invalid_idempotency_key" && /idempotência/.test(e.message));
  assert.throws(() => validateRefundInput({ amount: 10.999 }, null),
    (e) => e.code === "invalid_amount");
  const hash = refundRequestHash({ chargeId: "c1", amountMinor: 10000, reason: "x" });
  assert.equal(hash, refundRequestHash({ chargeId: "c1", amountMinor: 10000, reason: "x" }));
  assert.notEqual(hash, refundRequestHash({ chargeId: "c1", amountMinor: 10000, reason: "y" }));
});

test("classificação: refunded só cobrindo o total; refused/failed é falha", () => {
  assert.equal(classifyProviderRefunds(
    [{ id: "rfd_1", status: "refunded", amount: 10000 }], 10000).status, "refunded");
  // Parcial devolvido não fecha o estorno integral.
  const partial = classifyProviderRefunds(
    [{ id: "rfd_1", status: "refunded", amount: 4000 }], 10000);
  assert.equal(partial.status, "processing");
  assert.equal(partial.refundedMinor, 4000);
  const refused = classifyProviderRefunds(
    [{ id: "rfd_1", status: "refused", amount: 10000 }], 10000);
  assert.equal(refused.status, "failed");
  assert.match(refused.message, /recusado pelo provedor/);
  assert.equal(classifyProviderRefunds(
    [{ id: "rfd_1", status: "failed", amount: 10000 }], 10000).status, "failed");
  const partialFailed = classifyProviderRefunds([
    { id: "rfd_1", status: "refunded", amount: 4000 },
    { id: "rfd_2", status: "failed", amount: 6000 },
  ], 10000);
  assert.equal(partialFailed.status, "failed");
  assert.equal(partialFailed.code, "refund_partial_failed");
  assert.equal(partialFailed.partial, true);
  for (const status of ["pending", "approved", "processing",
    "bank_details_received", "ted_processing"])
    assert.equal(classifyProviderRefunds(
      [{ id: "rfd_1", status, amount: 10000 }], 10000).status, "processing", status);
  const boleto = classifyProviderRefunds(
    [{ id: "rfd_1", status: "awaiting_bank_details", amount: 10000 }], 10000);
  assert.equal(boleto.status, "processing");
  assert.match(boleto.message, /dados bancários/);
  // Lista vazia é ambígua: processing retryable, nunca failed preso.
  const empty = classifyProviderRefunds([], 10000);
  assert.equal(empty.status, "processing");
  assert.equal(empty.retryable, true);
  // Mistura failed+processing segue processing (o em andamento pode devolver).
  assert.equal(classifyProviderRefunds([
    { id: "rfd_1", status: "failed", amount: 6000 },
    { id: "rfd_2", status: "processing", amount: 4000 },
  ], 10000).status, "processing");
  // Mesmo rfd_ repetido conta uma vez na soma.
  const dup = classifyProviderRefunds([
    { id: "rfd_1", status: "refunded", amount: 4000 },
    { id: "rfd_1", status: "refunded", amount: 4000 },
  ], 10000);
  assert.equal(dup.refundedMinor, 4000);
  assert.equal(dup.status, "processing");
});

test("resposta da Z2PAY: processResults prevalece sobre refunds inicial", () => {
  const refunds = extractProviderRefunds({
    refunds: [{ id: "rfd_1", status: "pending", amount: 10000 }],
    processResults: [{ success: true,
      refund: { id: "rfd_1", status: "refunded", amount: 10000 } }],
  });
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].status, "refunded");
  assert.equal(extractProviderRefunds(
    { refund: { id: "rfd_2", status: "processing", amount: 500 } })[0].id, "rfd_2");
});

test("provider: Pix/cartão refunded síncrono com chave da tentativa", async () => {
  const calls = [];
  const provider = getChargeProvider(z2payEnv, { request: async (args) => {
    calls.push(args);
    return { status: 200, data: {
      refunds: [{ id: "rfd_1", status: "pending", amount: 10000 }],
      processResults: [{ success: true,
        refund: { id: "rfd_1", status: "refunded", amount: 10000 } }],
    } };
  } });
  const outcome = await provider.refundCharge({
    charge, reason: "Cliente cancelou", idempotencyKey: "refund:tentativa-1",
  });
  assert.equal(outcome.status, "refunded");
  assert.equal(calls[0].path, "/transactions/txn_1/refund");
  assert.equal(calls[0].idempotencyKey, "refund:tentativa-1");
  assert.equal(calls[0].body.reason, "Cliente cancelou");
});

test("provider: pending vira processing e failed vira failed (não finge)", async () => {
  const pending = getChargeProvider(z2payEnv, { request: async () => ({
    status: 200, data: { refunds: [{ id: "rfd_1", status: "pending", amount: 10000 }] },
  }) });
  const p = await pending.refundCharge({ charge, idempotencyKey: "refund:t1" });
  assert.equal(p.status, "processing");
  assert.equal(p.pending, true);
  assert.deepEqual(p.providerRefundIds, ["rfd_1"]);
  const failed = getChargeProvider(z2payEnv, { request: async () => ({
    status: 200, data: { refunds: [{ id: "rfd_1", status: "failed", amount: 10000 }] },
  }) });
  const f = await failed.refundCharge({ charge, idempotencyKey: "refund:t2" });
  assert.equal(f.status, "failed");
  assert.match(f.message, /Nada foi devolvido/);
});

test("provider: 409 reconcilia; rede desconhecida fica processing retido", async () => {
  const already = getChargeProvider(z2payEnv, { request: async (args) => {
    if (args.path.endsWith("/refund")) {
      const e = new Error("conflito"); e.status = 409; throw e;
    }
    return { status: 200, data: { id: "txn_1", status: "refunded" } };
  } });
  assert.equal((await already.refundCharge({ charge })).status, "refunded");
  const notRefundable = getChargeProvider(z2payEnv, { request: async (args) => {
    if (args.path.endsWith("/refund")) {
      const e = new Error("conflito"); e.status = 409; throw e;
    }
    return { status: 200, data: { id: "txn_1", status: "paid" } };
  } });
  // 409 com transação ainda paid é transitório: processing retryable
  // com http persistível, nunca failed definitivo na 1ª tentativa.
  const nr = await notRefundable.refundCharge({ charge });
  assert.equal(nr.status, "processing");
  assert.equal(nr.retryable, true);
  assert.equal(nr.providerHttpStatus, 409);
  const network = getChargeProvider(z2payEnv, { request: async () => {
    throw new Error("timeout");
  } });
  const n = await network.refundCharge({ charge });
  assert.equal(n.status, "processing");
  assert.equal(n.code, "refund_confirmation_pending");
  assert.match(n.message, /repetida automaticamente sem duplicar/);
  const missing = getChargeProvider(z2payEnv, { request: async () => {
    throw new Error("não deveria chamar");
  } });
  const missingOutcome = await missing.refundCharge({
    charge: { id: "c", provider_charge_id: null, amount_minor: "100" },
  });
  assert.equal(missingOutcome.status, "failed");
  assert.equal(missingOutcome.retryable, false);
});

test("provider: consulta GET /refunds/:id reconcilia processing", async () => {
  const provider = getChargeProvider(z2payEnv, { request: async (args) => {
    assert.equal(args.path, "/refunds/rfd_1");
    return { status: 200, data: { id: "rfd_1", status: "refunded", amount: 10000 } };
  } });
  const outcome = await provider.fetchRefundStatus("rfd_1", 10000);
  assert.equal(outcome.status, "refunded");
});

test("webhook refund.*: ciclo completo mapeado sem fingir", () => {
  const map = (type, extra = {}) => mapZ2PayWebhookEvent({
    type, data: { id: "rfd_1", transactionId: "txn_1", amount: 10000, ...extra },
  });
  assert.equal(map("refund.created").refundStatus, "processing");
  assert.equal(map("refund.processing").refundStatus, "processing");
  assert.equal(map("refund.awaiting_bank_details").refundStatus, "processing");
  assert.equal(map("refund.refunded").refundStatus, "refunded");
  assert.equal(map("refund.failed").refundStatus, "failed");
  assert.equal(map("refund.refused").refundStatus, "failed");
  assert.equal(mapZ2PayWebhookEvent({
    type: "refund.refunded", data: { id: "rfd_1" },
  }).kind, "ignore");
});

test("saldo: retido em estorno sai do disponível; já sacado negativa", () => {
  // Fatia de 90 retida (refund_pending não entra em paid): disponível 0.
  const held = computeRecipientBalance({
    paidSplitMinor: 0, refundPendingSplitMinor: 9000, withdrawals: [],
  });
  assert.equal(held.availableMinor, 0);
  assert.equal(held.refundPendingSplitMinor, 9000);
  // Já sacou 50 e o estorno confirmou (paid volta a 0): saldo -50,
  // futuros créditos compensam e saque novo fica bloqueado.
  const negative = computeRecipientBalance({
    paidSplitMinor: 0,
    withdrawals: [{ amountMinor: 5000, status: "paid" }],
    reserves: [{ amountMinor: 2000, status: "active" }],
  });
  assert.equal(negative.availableMinor, -7000);
});

test("forma pública e mensagens em português por status", () => {
  const base = {
    id: "r1", charge_id: "c1", amount_minor: "10000", currency: "BRL",
    reason: "Cliente cancelou", provider_refund_ids: ["rfd_1"],
    attempts: 1, created_at: new Date(), completed_at: null,
  };
  const processing = publicRefund({ ...base, status: "processing" });
  assert.equal(processing.amount, 100);
  assert.match(processing.message, /retido/);
  assert.equal(processing.failure_code, null);
  const failed = publicRefund({ ...base, status: "failed",
    failure_code: "refund_refused", failure_message: "Recusado." });
  assert.equal(failed.failure_code, "refund_refused");
  assert.equal(failed.message, "Recusado.");
  assert.match(refundMessage({ status: "refunded" }), /Estorno concluído/);
});

test("migração 022: registro, trava de um vivo e fatia refund_pending", async () => {
  const sql = await readFile(
    new URL("../../database/migrations/022_charge_refunds.sql", import.meta.url),
    "utf8");
  assert.match(sql, /create table if not exists public\.zp_charge_refunds/);
  assert.match(sql, /unique \(product_id, environment, idempotency_key\)/);
  assert.match(sql, /where status in \('processing','refunded'\)/);
  assert.match(sql, /'refund_pending'/);
  assert.match(sql, /legacy-refund:/);
  const index = await readFile(
    new URL("../src/index.js", import.meta.url), "utf8");
  assert.match(index, /022_charge_refunds/);
});
