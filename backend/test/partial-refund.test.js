// Estorno parcial (retenção % da política de cancelamento):
// reversão proporcional empresa/autônomo/taxa com soma exata,
// claim idempotente com teto do restante, finalize mantendo a
// cobrança paid com o retido, parciais sucessivos fechando o
// total, webhook charge.partially_refunded e rota parcial da
// Z2PAY (POST /payments/:id/refund com amount em centavos).
// Sem banco/rede real (pool falso em memória).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  allocateProportionalAmount, proportionalSplitReversal, publicRefund,
  validateRefundInput,
} from "../src/refunds-core.js";
import { getChargeProvider } from "../src/providers/charge-provider.js";
import {
  claimRefund, finalizeRefund, recordProviderRefund,
} from "../src/charges.js";
import { planSplitReallocation } from "../src/reallocate-core.js";
import { computeRecipientBalance } from "../src/z2pay-core.js";

const z2payEnv = {
  ZAILOM_PAY_CHARGE_PROVIDER: "z2pay", Z2PAY_ENABLED: "true",
  Z2PAY_ENVIRONMENT: "sandbox", Z2PAY_API_KEY: "k",
  Z2PAY_API_BASE_URL: "https://api.sandbox.z2pay.com/v1",
};
const product = { id: "p1", code: "booking", environment: "sandbox" };

test("proporcional: R$100 (20/70/10), estorno R$50 reverte 10/35/5", () => {
  const plan = proportionalSplitReversal([
    { beneficiary_type: "autonomous", amount_minor: 7000, participant_id: "a1" },
    { beneficiary_type: "company", amount_minor: 2000, participant_id: "c1" },
    { beneficiary_type: "zailom_fee", amount_minor: 1000 },
  ], 5000);
  assert.deepEqual(plan.map((s) => [s.beneficiary_type, s.amount_minor,
    s.retained_amount_minor]), [
    ["company", 1000, 1000],
    ["autonomous", 3500, 3500],
    ["zailom_fee", 500, 500],
  ]);
  assert.equal(plan.reduce((sum, s) => sum + s.amount_minor, 0), 5000);
});

test("proporcional: maior resto soma exata e nunca passa da fatia", () => {
  assert.deepEqual(allocateProportionalAmount([333, 333, 334], 100),
    [33, 33, 34]);
  assert.deepEqual(allocateProportionalAmount([1, 1, 1], 1), [1, 0, 0]);
  assert.deepEqual(allocateProportionalAmount([0, 5000], 5000), [0, 5000]);
  assert.throws(() => allocateProportionalAmount([100], 101),
    (e) => e.code === "refund_amount_exceeds_remaining");
  // Segundo parcial sobre o restante mantém a proporção e fecha.
  const entries = [
    { beneficiary_type: "company", amount_minor: 333,
      refunded_amount_minor: 33, refund_pending_amount_minor: 0 },
    { beneficiary_type: "autonomous", amount_minor: 667,
      refunded_amount_minor: 67, refund_pending_amount_minor: 0 },
  ];
  const plan = proportionalSplitReversal(entries, 900);
  assert.deepEqual(plan.map((s) => s.amount_minor), [300, 600]);
  assert.deepEqual(plan.map((s) => s.retained_amount_minor), [0, 0]);
});

test("provider: parcial vai p/ /payments/:id/refund com amount", async () => {
  const calls = [];
  const provider = getChargeProvider(z2payEnv, { request: async (args) => {
    calls.push(args);
    return { status: 200, data: {
      refund: { id: "rfd_1", status: "pending", amount: 5000 },
      processResult: { success: true,
        refund: { id: "rfd_1", status: "refunded", amount: 5000 } },
    } };
  } });
  const charge = { id: "c1", provider_charge_id: "txn_1",
    provider_payment_id: "pay_1", amount_minor: "10000" };
  const outcome = await provider.refundCharge({
    charge, reason: "Cancelamento com retenção de 50%",
    idempotencyKey: "refund:r1", amountMinor: 5000,
  });
  assert.equal(outcome.status, "refunded");
  assert.equal(outcome.refundedMinor, 5000);
  assert.equal(calls[0].path, "/payments/pay_1/refund");
  assert.deepEqual(calls[0].body,
    { amount: 5000, reason: "Cancelamento com retenção de 50%" });
  assert.equal(calls[0].idempotencyKey, "refund:r1");
  // Integral continua pela transação, sem amount.
  const full = getChargeProvider(z2payEnv, { request: async (args) => {
    calls.push(args);
    return { status: 200, data: { refunds: [
      { id: "rfd_2", status: "refunded", amount: 10000 }] } };
  } });
  await full.refundCharge({ charge, reason: "x", amountMinor: 10000 });
  assert.equal(calls[1].path, "/transactions/txn_1/refund");
  assert.deepEqual(calls[1].body, { reason: "x" });
});

test("provider: parcial sem pay_ gravado resolve o pagamento pago", async () => {
  const calls = [];
  const provider = getChargeProvider(z2payEnv, { request: async (args) => {
    calls.push(args);
    if (args.method === "GET")
      return { status: 200, data: { id: "txn_1", status: "paid",
        payments: [{ id: "pay_9", status: "paid", amount: 10000 }] } };
    return { status: 200, data: {
      refund: { id: "rfd_1", status: "refunded", amount: 2500 } } };
  } });
  const outcome = await provider.refundCharge({
    charge: { id: "c1", provider_charge_id: "txn_1",
      provider_payment_id: null, amount_minor: "10000" },
    reason: "parcial", amountMinor: 2500,
  });
  assert.equal(outcome.status, "refunded");
  assert.equal(calls[1].path, "/payments/pay_9/refund");
  assert.equal(calls[1].body.amount, 2500);
});

test("sandbox: confirma exatamente o parcial pedido", async () => {
  const provider = getChargeProvider(
    { ZAILOM_PAY_CHARGE_PROVIDER: "sandbox" });
  const outcome = await provider.refundCharge({
    charge: { id: "c1", amount_minor: "10000" }, amountMinor: 5000,
  });
  assert.equal(outcome.status, "refunded");
  assert.equal(outcome.refundedMinor, 5000);
  assert.equal(outcome.simulated, true);
});

test("forma pública parcial: acumulado, restante e split_reversal", () => {
  const pub = publicRefund({
    id: "r1", charge_id: "c1", status: "refunded", amount_minor: "5000",
    charge_amount_minor: "10000", refunded_before_minor: "0",
    total_refunded_minor: "5000", refunded_amount_minor: "5000",
    is_partial: true, currency: "BRL", reason: "retenção 50%",
    provider_refund_ids: ["rfd_1"], attempts: 1,
    split_reversal: [
      { beneficiary_type: "company", amount_minor: 1000,
        retained_amount_minor: 1000 },
      { beneficiary_type: "autonomous", amount_minor: 3500,
        retained_amount_minor: 3500 },
      { beneficiary_type: "zailom_fee", amount_minor: 500,
        retained_amount_minor: 500 },
    ],
    created_at: new Date(), completed_at: new Date(),
  });
  assert.equal(pub.amount, 50);
  assert.equal(pub.is_partial, true);
  assert.equal(pub.completes_refund, false);
  assert.equal(pub.charge_amount, 100);
  assert.equal(pub.total_refunded_amount, 50);
  assert.equal(pub.remaining_amount, 50);
  assert.deepEqual(pub.split_reversal.map((s) => s.amount), [10, 35, 5]);
  assert.match(pub.message, /Estorno parcial concluído: R\$ 50,00/);
});

test("saldo: retido da política sacável, parte em estorno não", () => {
  // Empresa: fatia 20, reversão em andamento 10, retido 10.
  const balance = computeRecipientBalance({
    paidSplitMinor: 1000, refundPendingSplitMinor: 1000, withdrawals: [],
  });
  assert.equal(balance.availableMinor, 1000);
  assert.equal(balance.refundPendingSplitMinor, 1000);
});

test("realocação bloqueada após parcial confirmado", () => {
  assert.throws(() => planSplitReallocation({
    charge: { status: "paid", amount_minor: "10000" },
    entries: [
      { beneficiary_type: "company", amount_minor: "2000",
        participant_id: "11111111-1111-4111-8111-111111111111",
        external_recipient_id: "rec_c", status: "paid",
        refunded_amount_minor: "1000", refund_pending_amount_minor: "0" },
      { beneficiary_type: "autonomous", amount_minor: "7000",
        participant_id: "22222222-2222-4222-8222-222222222222",
        external_recipient_id: "rec_a", status: "paid",
        refunded_amount_minor: "3500", refund_pending_amount_minor: "0" },
      { beneficiary_type: "zailom_fee", amount_minor: "1000",
        participant_id: null, external_recipient_id: "rec_o",
        status: "paid", refunded_amount_minor: "500",
        refund_pending_amount_minor: "0" },
    ],
    input: { company: { participantId: null, recipientId: null, amountMinor: 9000 },
      autonomous: null },
    recipients: {},
  }), (e) => e.code === "split_reallocation_not_allowed" &&
    /estorno parcial/.test(e.message));
});

// --- Pool falso p/ claim + finalize ------------------------------------------
function fakePool() {
  const state = {
    charge: { id: "c1", product_id: "p1", environment: "sandbox",
      external_reference: "ext-1", amount_minor: "10000", currency: "BRL",
      method: "PIX", status: "paid", provider_code: "z2pay",
      provider_charge_id: "txn_1", provider_payment_id: "pay_1",
      paid_at: new Date(), created_at: new Date() },
    refunds: [],
    split: [
      { id: "s1", beneficiary_type: "company", amount_minor: "2000",
        participant_id: "part-c", external_recipient_id: "rec_c",
        status: "paid", refunded_amount_minor: "0",
        refund_pending_amount_minor: "0" },
      { id: "s2", beneficiary_type: "autonomous", amount_minor: "7000",
        participant_id: "part-a", external_recipient_id: "rec_a",
        status: "paid", refunded_amount_minor: "0",
        refund_pending_amount_minor: "0" },
      { id: "s3", beneficiary_type: "zailom_fee", amount_minor: "1000",
        participant_id: null, external_recipient_id: "rec_o",
        status: "paid", refunded_amount_minor: "0",
        refund_pending_amount_minor: "0" },
    ],
    webhooks: [],
  };
  const refundRow = (r) => ({ ...r });
  const query = async (sql, params = []) => {
    const q = sql.replace(/\s+/g, " ").trim();
    if (/^(begin|commit|rollback)$/i.test(q)) return { rows: [], rowCount: 0 };
    if (q.includes("pg_advisory_xact_lock")) return { rows: [], rowCount: 1 };
    if (q.includes("insert into public.zp_webhook_deliveries")) {
      state.webhooks.push({ type: params[2], payload: JSON.parse(params[3]) });
      return { rows: [{ id: `w${state.webhooks.length}`, event_id: params[1] }],
        rowCount: 1 };
    }
    if (q.includes("update public.zp_webhook_deliveries") ||
        q.includes("from public.zp_webhook_deliveries"))
      return { rows: [], rowCount: 0 };
    if (q.includes("insert into public.zp_charge_status_events"))
      return { rows: [], rowCount: 1 };
    if (q.startsWith("update public.zp_charges")) {
      state.charge.status = "refunded";
      return { rows: [{ ...state.charge }], rowCount: 1 };
    }
    if (q.includes("from public.zp_charges"))
      return { rows: [{ ...state.charge }], rowCount: 1 };
    if (q.includes("from public.zp_charge_split_entries"))
      return { rows: state.split.map((e) => ({ ...e })),
        rowCount: state.split.length };
    if (q.startsWith("update public.zp_charge_split_entries")) {
      if (q.includes("refunded_amount_minor = refunded_amount_minor")) {
        const entry = state.split.find((e) => e.id === params[0]);
        entry.refunded_amount_minor = String(
          Number(entry.refunded_amount_minor) + params[2]);
        entry.refund_pending_amount_minor = "0";
        entry.status = Number(entry.refunded_amount_minor) >=
          Number(entry.amount_minor) ? "reversed" : "paid";
      } else { // hold: params [chargeId, beneficiaryType, pending]
        const entry = state.split.find(
          (e) => e.beneficiary_type === params[1]);
        entry.refund_pending_amount_minor = String(params[2]);
        entry.status = Number(entry.amount_minor) -
            Number(entry.refunded_amount_minor) - params[2] <= 0
          ? "refund_pending" : "paid";
      }
      return { rows: [], rowCount: 1 };
    }
    if (q.includes("select 1 from public.zp_charge_refunds"))
      return { rows: [], rowCount: 0 };
    if (q.startsWith("insert into public.zp_charge_refunds")) {
      const fromProvider = q.includes("provider_refund_ids, provider_refund_details");
      const row = {
        id: params[0], charge_id: params[1], product_id: params[2],
        environment: params[3], idempotency_key: params[4],
        request_hash: params[5], amount_minor: String(params[6]),
        currency: params[7], reason: params[8], status: "processing",
        provider_code: params[9],
        provider_refund_ids: fromProvider ? JSON.parse(params[10]) : [],
        provider_refund_details: fromProvider ? JSON.parse(params[11]) : [],
        provider_status: fromProvider ? params[12] : null,
        refunded_amount_minor: "0", failure_code: null,
        failure_message: null, attempts: 0, retry_count: 0,
        next_attempt_at: new Date(),
        retry_deadline_at: new Date(Date.now() + 3600_000),
        manual_queue_at: null, created_at: new Date(), completed_at: null,
        is_partial: params[fromProvider ? 15 : 12],
        charge_amount_minor: String(params[fromProvider ? 16 : 13]),
        refunded_before_minor: String(params[fromProvider ? 17 : 14]),
        total_refunded_minor: String(params[fromProvider ? 17 : 14]),
        split_reversal: JSON.parse(params[fromProvider ? 18 : 15]),
      };
      if (state.refunds.some((r) =>
          r.idempotency_key === row.idempotency_key))
        return { rows: [], rowCount: 0 };
      state.refunds.push(row);
      return { rows: [refundRow(row)], rowCount: 1 };
    }
    if (q.startsWith("update public.zp_charge_refunds")) {
      const row = state.refunds.find((r) => r.id === params[0]) ??
        state.refunds.find((r) => r.status === "processing");
      if (q.includes("status='refunded'") && q.includes("total_refunded_minor=$2")) {
        row.status = "refunded";
        row.refunded_amount_minor = row.amount_minor;
        row.total_refunded_minor = String(params[1]);
        row.provider_refund_ids = JSON.parse(params[2]);
        row.provider_refund_details = JSON.parse(params[3]);
        row.next_attempt_at = null;
        row.completed_at = new Date();
      }
      return { rows: [refundRow(row)], rowCount: 1 };
    }
    if (q.includes("from public.zp_charge_refunds")) {
      if (q.includes("provider_refund_ids @>")) {
        const wanted = JSON.parse(params[1])[0];
        const rows = state.refunds.filter((r) =>
          r.provider_refund_ids.includes(wanted));
        return { rows: rows.map(refundRow), rowCount: rows.length };
      }
      if (q.includes("where product_id = $1 and environment = $2")) {
        const rows = state.refunds.filter(
          (r) => r.idempotency_key === params[2]);
        return { rows: rows.map(refundRow), rowCount: rows.length };
      }
      if (q.includes("where id = $1")) {
        const rows = state.refunds.filter((r) => r.id === params[0]);
        return { rows: rows.map(refundRow), rowCount: rows.length };
      }
      if (q.includes("status = 'processing'")) {
        const rows = state.refunds.filter((r) => r.status === "processing" ||
          (r.status === "failed" && r.next_attempt_at != null));
        return { rows: rows.map(refundRow), rowCount: rows.length };
      }
      if (q.includes("status='refunded'") || q.includes("status = 'refunded'")) {
        const rows = state.refunds.filter((r) => r.status === "refunded");
        return { rows: rows.map(refundRow), rowCount: rows.length };
      }
      // totalRefundedMinor / proven / latestRefund
      const rows = q.includes("order by created_at desc limit 1")
        ? state.refunds.slice(-1) : state.refunds;
      return { rows: rows.map(refundRow), rowCount: rows.length };
    }
    throw new Error(`query não simulada: ${q.slice(0, 140)}`);
  };
  return { state, query,
    connect: async () => ({ query, release() {} }) };
}

const refundInput = (amount, key) => validateRefundInput(
  { amount, reason: "Cancelamento com retenção" }, key);

test("claim+finalize parcial: retido fica, cobrança paid, webhook parcial", async () => {
  const pool = fakePool();
  const claimed = await claimRefund(
    pool, product, "c1", refundInput(50, "cancelamento-1"));
  assert.equal(claimed.replay, false);
  assert.equal(claimed.refund.is_partial, true);
  assert.deepEqual(claimed.refund.split_reversal.map((s) => s.amount_minor),
    [1000, 3500, 500]);
  // Só a parte em estorno retida; fatias seguem paid com o retido.
  assert.deepEqual(pool.state.split.map((e) =>
    [e.status, e.refund_pending_amount_minor]),
    [["paid", "1000"], ["paid", "3500"], ["paid", "500"]]);
  // Replay mesma chave/valor: mesma linha, sem duplicar.
  const replay = await claimRefund(
    pool, product, "c1", refundInput(50, "cancelamento-1"));
  assert.equal(replay.replay, true);
  assert.equal(replay.refund.id, claimed.refund.id);
  assert.equal(pool.state.refunds.length, 1);
  // Outro valor com outra chave durante o processing: conflito.
  await assert.rejects(
    claimRefund(pool, product, "c1", refundInput(30, "cancelamento-x")),
    (e) => e.code === "refund_in_progress");
  const done = await finalizeRefund(pool, product, claimed.refund.id, {
    status: "refunded", providerRefundIds: ["rfd_1"],
    providerRefundDetails: [{ id: "rfd_1", status: "refunded",
      amount_minor: 5000 }],
    providerStatus: "refunded", refundedMinor: 5000,
  });
  assert.equal(done.charge.status, "paid");
  assert.equal(done.refund.status, "refunded");
  assert.equal(done.refund.total_refunded_minor, "5000");
  assert.deepEqual(pool.state.split.map((e) =>
    [e.status, e.refunded_amount_minor, e.refund_pending_amount_minor]),
    [["paid", "1000", "0"], ["paid", "3500", "0"], ["paid", "500", "0"]]);
  const webhook = pool.state.webhooks.at(-1);
  assert.equal(webhook.type, "charge.partially_refunded");
  assert.equal(webhook.payload.charge.status, "paid");
  assert.equal(webhook.payload.refund.amount, 50);
  assert.equal(webhook.payload.refund.total_refunded_amount, 50);
  assert.equal(webhook.payload.refund.remaining_amount, 50);
});

test("parciais sucessivos: teto do restante e fechamento integral", async () => {
  const pool = fakePool();
  const first = await claimRefund(
    pool, product, "c1", refundInput(50, "cancelamento-1"));
  await finalizeRefund(pool, product, first.refund.id, {
    status: "refunded", providerRefundIds: ["rfd_1"],
    providerRefundDetails: [{ id: "rfd_1", status: "refunded",
      amount_minor: 5000 }],
    refundedMinor: 5000,
  });
  // Acima do restante (R$ 50): recusa em português, nada devolvido.
  await assert.rejects(
    claimRefund(pool, product, "c1", refundInput(60, "cancelamento-2")),
    (e) => e.code === "refund_amount_exceeds_remaining" &&
      /restam R\$ 50,00/.test(e.message));
  // Replay do primeiro parcial já confirmado não vira erro de teto.
  const replay = await claimRefund(
    pool, product, "c1", refundInput(50, "cancelamento-1"));
  assert.equal(replay.refund.id, first.refund.id);
  // Segundo parcial fecha o total: cobrança refunded, split reversed.
  const second = await claimRefund(
    pool, product, "c1", refundInput(50, "cancelamento-2"));
  assert.deepEqual(second.refund.split_reversal.map((s) => s.amount_minor),
    [1000, 3500, 500]);
  const done = await finalizeRefund(pool, product, second.refund.id, {
    status: "refunded", providerRefundIds: ["rfd_2"],
    providerRefundDetails: [{ id: "rfd_2", status: "refunded",
      amount_minor: 5000 }],
    refundedMinor: 5000,
  });
  assert.equal(done.charge.status, "refunded");
  assert.equal(done.refund.total_refunded_minor, "10000");
  assert.deepEqual(pool.state.split.map((e) =>
    [e.status, e.refunded_amount_minor]),
    [["reversed", "2000"], ["reversed", "7000"], ["reversed", "1000"]]);
  assert.equal(pool.state.webhooks.at(-1).type, "charge.refunded");
});

test("parcial sem Idempotency-Key é recusado antes do provedor", async () => {
  const pool = fakePool();
  await assert.rejects(
    claimRefund(pool, product, "c1", refundInput(50, null)),
    (e) => e.code === "idempotency_key_required");
  assert.equal(pool.state.refunds.length, 0);
});

test("webhook externo parcial: cria linha parcial e não duplica no replay", async () => {
  const pool = fakePool();
  const outcome = {
    status: "refunded", retryable: true, providerRefundIds: ["rfd_ext"],
    providerRefundDetails: [{ id: "rfd_ext", status: "refunded",
      amount_minor: 5000 }],
    providerStatus: "refunded", refundedMinor: 5000,
  };
  const done = await recordProviderRefund(
    pool, product, { ...pool.state.charge }, outcome);
  assert.equal(done.charge.status, "paid");
  assert.equal(done.refund.is_partial, true);
  assert.equal(done.refund.amount_minor, "5000");
  assert.deepEqual(pool.state.split.map((e) => e.refunded_amount_minor),
    ["1000", "3500", "500"]);
  const again = await recordProviderRefund(
    pool, product, { ...pool.state.charge }, outcome);
  assert.equal(again.refund.id, done.refund.id);
  assert.equal(pool.state.refunds.length, 1);
  assert.deepEqual(pool.state.split.map((e) => e.refunded_amount_minor),
    ["1000", "3500", "500"]);
});

test("migração 025: colunas parciais e um processing por cobrança", async () => {
  const sql = await readFile(new URL(
    "../../database/migrations/025_partial_refunds.sql", import.meta.url),
    "utf8");
  for (const col of ["is_partial", "charge_amount_minor",
    "refunded_before_minor", "total_refunded_minor", "split_reversal",
    "refunded_amount_minor", "refund_pending_amount_minor"])
    assert.match(sql, new RegExp(`add column if not exists ${col}`), col);
  assert.match(sql, /drop index if exists public\.zp_charge_refunds_live_charge_idx/);
  assert.match(sql, /zp_charge_refunds_processing_charge_idx/);
  assert.match(sql, /where status = 'processing'/);
  const index = await readFile(
    new URL("../src/index.js", import.meta.url), "utf8");
  assert.match(index, /025_partial_refunds/);
});
