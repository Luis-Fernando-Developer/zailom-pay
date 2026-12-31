// Retry seguro do estorno: ambíguo/transitório nunca vira failed
// definitivo, failed terminal retenta até 3x, janela de 24h cai na
// fila manual sem liberar hold, http/Retry-After persistidos e
// worker com lease. Sem banco/rede real (pool falso em memória).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  classifyProviderRefunds, mergeProviderRefundDetails, publicRefund,
  refundedMinorFromDetails, refundRetryDecision, refundRetryDelaySeconds,
  REFUND_RETRY_BACKOFF_SECONDS,
} from "../src/refunds-core.js";
import { getChargeProvider } from "../src/providers/charge-provider.js";
import { parseRetryAfterSeconds } from "../src/providers/z2pay.js";
import { finalizeRefund } from "../src/charges.js";

const z2payEnv = {
  ZAILOM_PAY_CHARGE_PROVIDER: "z2pay", Z2PAY_ENABLED: "true",
  Z2PAY_ENVIRONMENT: "sandbox", Z2PAY_API_KEY: "k",
  Z2PAY_API_BASE_URL: "https://api.sandbox.z2pay.com/v1",
};
const charge = { id: "chg-1", provider_charge_id: "txn_1", amount_minor: "10000" };
const httpError = (status, extra = {}) => Object.assign(
  new Error(`http ${status}`), { status, code: `E${status}`, ...extra });

test("backoff 30s..1h com jitter, Retry-After prevalece", () => {
  assert.deepEqual(REFUND_RETRY_BACKOFF_SECONDS,
    [30, 60, 120, 300, 900, 1800, 3600]);
  assert.equal(refundRetryDelaySeconds(0, null, () => 0.5), 30);
  assert.equal(refundRetryDelaySeconds(1, null, () => 0.5), 60);
  assert.equal(refundRetryDelaySeconds(99, null, () => 0.5), 3600);
  assert.equal(refundRetryDelaySeconds(0, 900, () => 0.5), 900);
  const jittered = refundRetryDelaySeconds(0, null, () => 1);
  assert.ok(jittered >= 24 && jittered <= 36);
});

test("Retry-After: segundos e data HTTP", () => {
  assert.equal(parseRetryAfterSeconds("120"), 120);
  assert.equal(parseRetryAfterSeconds(null), null);
  const now = Date.parse("2026-12-27T12:00:00Z");
  assert.equal(parseRetryAfterSeconds("Sun, 27 Dec 2026 12:02:00 GMT", now), 120);
});

test("decisão: ambíguo retenta, failed máx 3, 24h manual, não-retryável para", () => {
  const now = 1_000_000;
  const amb = { status: "processing", retryable: true, code: "refund_confirmation_pending" };
  assert.equal(refundRetryDecision({ outcome: amb, retryCount: 0, now,
    deadlineAt: now + 1000 }).action, "retry");
  assert.equal(refundRetryDecision({ outcome: amb, retryCount: 9, now,
    deadlineAt: now - 1 }).action, "manual");
  const failed = { status: "failed", retryable: true, code: "refund_refused", refundedMinor: 0 };
  assert.equal(refundRetryDecision({ outcome: failed, retryCount: 2, now,
    deadlineAt: now + 1000 }).action, "retry");
  assert.equal(refundRetryDecision({ outcome: failed, retryCount: 3, now,
    deadlineAt: now + 1000 }).action, "failed");
  assert.equal(refundRetryDecision({ outcome: failed, retryCount: 0, now,
    deadlineAt: now - 1 }).action, "failed");
  const terminal = { status: "failed", retryable: false,
    code: "refund_provider_charge_missing", refundedMinor: 0 };
  assert.equal(refundRetryDecision({ outcome: terminal, retryCount: 0, now,
    deadlineAt: now + 1000 }).action, "failed");
  const partialManual = { status: "processing", retryable: false,
    code: "refund_not_refundable", refundedMinor: 4000 };
  assert.equal(refundRetryDecision({ outcome: partialManual, retryCount: 0, now,
    deadlineAt: now + 1000 }).action, "manual");
});

test("detalhes por rfd_: merge e soma sem duplicar", () => {
  const merged = mergeProviderRefundDetails(
    [{ id: "rfd_1", status: "processing", amount_minor: 4000 }],
    [{ id: "rfd_1", status: "refunded", amount_minor: 4000 },
     { id: "rfd_2", status: "refunded", amount_minor: 6000 }]);
  assert.equal(merged.length, 2);
  assert.equal(refundedMinorFromDetails(merged), 10000);
});

test("provider: 400/404/422/429/5xx transitórios com http e Retry-After", async () => {
  for (const status of [400, 404, 422, 429, 500, 503]) {
    const provider = getChargeProvider(z2payEnv, { request: async () => {
      throw httpError(status, { retryAfterSeconds: status === 429 ? 120 : null });
    } });
    const outcome = await provider.refundCharge({ charge, idempotencyKey: "refund:x" });
    assert.equal(outcome.status, "processing", String(status));
    assert.equal(outcome.retryable, true, String(status));
    assert.equal(outcome.providerHttpStatus, status);
    if (status === 429) {
      assert.equal(outcome.code, "refund_rate_limited");
      assert.equal(outcome.retryAfterSeconds, 120);
    }
  }
});

test("provider: 409 com transação terminal é failed não-retryável", async () => {
  const provider = getChargeProvider(z2payEnv, { request: async (args) => {
    if (args.path.endsWith("/refund")) throw httpError(409);
    return { status: 200, data: { id: "txn_1", status: "cancelled" } };
  } });
  const outcome = await provider.refundCharge({ charge });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.retryable, false);
  assert.equal(outcome.code, "refund_not_refundable");
  assert.equal(outcome.providerHttpStatus, 409);
});

test("provider: resposta vazia e failed+processing são processing", async () => {
  const empty = getChargeProvider(z2payEnv, { request: async () => (
    { status: 200, data: { refunds: [] } }) });
  const e = await empty.refundCharge({ charge });
  assert.equal(e.status, "processing");
  assert.equal(e.providerHttpStatus, 200);
  const mixed = getChargeProvider(z2payEnv, { request: async () => (
    { status: 200, data: { refunds: [
      { id: "rfd_1", status: "failed", amount: 6000 },
      { id: "rfd_2", status: "pending", amount: 4000 },
    ] } }) });
  assert.equal((await mixed.refundCharge({ charge })).status, "processing");
});

test("provider: reconciliação da transação antes de re-POST", async () => {
  const provider = getChargeProvider(z2payEnv, { request: async () => (
    { status: 200, data: { id: "txn_1", status: "paid" } }) });
  const state = await provider.fetchChargeRefundState("txn_1", 10000);
  assert.equal(state.outcome, null); // nada criado: re-POST mesma chave
  const partial = getChargeProvider(z2payEnv, { request: async () => (
    { status: 200, data: { id: "txn_1", status: "partially_refunded" } }) });
  assert.equal((await partial.fetchChargeRefundState("txn_1", 10000))
    .outcome.status, "processing");
});

// --- Pool falso p/ finalizeRefund -------------------------------------------
function fakePool(refund, chargeRow) {
  const state = { refund: { ...refund }, splitReleased: false, queries: [],
    split: [{ id: "s1", beneficiary_type: "company", amount_minor: "10000",
      participant_id: "part-1", external_recipient_id: "rec_1",
      status: "refund_pending", refunded_amount_minor: "0",
      refund_pending_amount_minor: "10000" }],
    webhooks: [] };
  const query = async (sql, params = []) => {
    state.queries.push(sql);
    const q = sql.replace(/\s+/g, " ");
    if (/^(begin|commit|rollback)$/i.test(q.trim()))
      return { rows: [], rowCount: 0 };
    if (q.includes("select 1 from public.zp_charge_refunds"))
      return { rows: [], rowCount: 0 };
    if (q.includes("from public.zp_charge_refunds where charge_id"))
      return { rows: [{ provider_refund_ids: state.refund.provider_refund_ids,
        provider_refund_details: state.refund.provider_refund_details,
        refunded_amount_minor: String(state.refund.refunded_amount_minor ?? 0) }],
        rowCount: 1 };
    if (q.includes("from public.zp_charge_refunds where id = $1"))
      return { rows: [{ ...state.refund }], rowCount: 1 };
    if (q.includes("update public.zp_charge_refunds") &&
        q.includes("returning")) {
      const r = state.refund;
      r.provider_refund_ids = JSON.parse(params[1]);
      r.provider_refund_details = JSON.parse(params[2]);
      r.refunded_amount_minor = Math.max(
        Number(r.refunded_amount_minor ?? 0), params[4]);
      r.failure_code = params[5];
      r.failure_message = params[6];
      if (params[7] != null) r.provider_http_status = params[7];
      r.last_error_code = params[8];
      if (q.includes("status = 'processing'") && q.includes("retry_count = retry_count + 1")) {
        r.status = "processing"; r.retry_count += 1;
        r.next_attempt_at = params[9]; r.manual_queue_at = null;
      } else if (q.includes("manual_queue_at = coalesce")) {
        r.status = "processing"; r.next_attempt_at = null;
        r.manual_queue_at = new Date();
      } else if (q.includes("status = 'failed'")) {
        r.status = "failed"; r.next_attempt_at = null;
        r.completed_at = new Date();
      }
      return { rows: [{ ...r }], rowCount: 1 };
    }
    if (q.includes("from public.zp_charge_split_entries"))
      return { rows: state.split.map((e) => ({ ...e })),
        rowCount: state.split.length };
    if (q.includes("update public.zp_charge_split_entries")) {
      // applySplitReversal: params [entryId, chargeId, reversal]
      const entry = state.split.find((e) => e.id === params[0]);
      if (entry && q.includes("refunded_amount_minor = refunded_amount_minor")) {
        entry.refunded_amount_minor = String(
          Number(entry.refunded_amount_minor) + params[2]);
        entry.refund_pending_amount_minor = "0";
        entry.status = Number(entry.refunded_amount_minor) >=
          Number(entry.amount_minor) ? "reversed" : "paid";
        state.splitReleased = true;
      }
      return { rows: [], rowCount: 1 };
    }
    if (q.includes("insert into public.zp_webhook_deliveries")) {
      state.webhooks.push({ type: params[2], payload: JSON.parse(params[3]) });
      return { rows: [{ id: "w1", event_id: params[1] }], rowCount: 1 };
    }
    if (q.includes("from public.zp_charges where id"))
      return { rows: [{ ...chargeRow }], rowCount: 1 };
    throw new Error(`query não simulada: ${q.slice(0, 120)}`);
  };
  return { state, query,
    connect: async () => ({ query, release() {} }) };
}

const baseRefund = {
  id: "r1", charge_id: "c1", product_id: "p1", environment: "sandbox",
  amount_minor: "10000", currency: "BRL", reason: "cancelou",
  status: "processing", provider_code: "z2pay",
  provider_refund_ids: [], provider_refund_details: [],
  provider_status: null, refunded_amount_minor: "0",
  failure_code: null, failure_message: null, attempts: 1, retry_count: 0,
  is_partial: false, charge_amount_minor: "10000",
  refunded_before_minor: "0", total_refunded_minor: "0", split_reversal: [],
  next_attempt_at: new Date(), retry_deadline_at: new Date(Date.now() + 3600_000),
  manual_queue_at: null, created_at: new Date(), completed_at: null,
};
const baseCharge = { id: "c1", product_id: "p1", status: "paid",
  amount_minor: "10000", currency: "BRL", external_reference: "ext-1",
  paid_at: new Date(), provider_code: "z2pay" };
const product = { id: "p1", code: "booking", environment: "sandbox" };

test("finalize: ambíguo fica processing, agenda retry e persiste http/erro", async () => {
  const pool = fakePool(baseRefund, baseCharge);
  const { refund } = await finalizeRefund(pool, product, "r1", {
    status: "processing", retryable: true, code: "refund_rate_limited",
    providerRefundIds: [], providerStatus: null, refundedMinor: 0,
    providerHttpStatus: 429, providerErrorCode: "RATE_LIMIT",
    retryAfterSeconds: 120, message: "Aguarde.",
  });
  assert.equal(refund.status, "processing");
  assert.equal(refund.retry_count, 1);
  assert.ok(new Date(refund.next_attempt_at) > new Date(Date.now() + 60_000));
  assert.equal(refund.provider_http_status, 429);
  assert.equal(refund.last_error_code, "RATE_LIMIT");
  assert.equal(pool.state.splitReleased, false);
});

test("finalize: failed terminal retenta até 3x, depois failed libera hold zero", async () => {
  const pool = fakePool(baseRefund, baseCharge);
  const outcome = { status: "failed", retryable: true, code: "refund_refused",
    providerRefundIds: ["rfd_1"], providerStatus: "failed", refundedMinor: 0,
    providerRefundDetails: [{ id: "rfd_1", status: "failed", amount_minor: 10000 }],
    providerHttpStatus: 200, message: "Recusado." };
  for (let i = 1; i <= 3; i++) {
    const { refund } = await finalizeRefund(pool, product, "r1", outcome);
    assert.equal(refund.status, "processing", `retry ${i}`);
    assert.equal(refund.retry_count, i);
    assert.equal(pool.state.splitReleased, false);
  }
  const { refund } = await finalizeRefund(pool, product, "r1", outcome);
  assert.equal(refund.status, "failed");
  assert.equal(refund.next_attempt_at, null);
  assert.equal(pool.state.splitReleased, true);
  // Webhook repetido não reabre terminal.
  const again = await finalizeRefund(pool, product, "r1", outcome);
  assert.equal(again.refund.status, "failed");
});

test("finalize: parcial terminal aplica o devolvido e libera o resto", async () => {
  const pool = fakePool({ ...baseRefund, retry_count: 3,
    provider_refund_ids: ["rfd_1"],
    provider_refund_details: [{ id: "rfd_1", status: "refunded", amount_minor: 4000 }],
    refunded_amount_minor: "4000" }, baseCharge);
  const { refund } = await finalizeRefund(pool, product, "r1", {
    status: "failed", retryable: true, partial: true,
    code: "refund_partial_failed", providerRefundIds: ["rfd_2"],
    providerStatus: "failed", refundedMinor: 4000,
    providerRefundDetails: [{ id: "rfd_2", status: "failed", amount_minor: 6000 }],
    message: "Parcial.",
  });
  assert.equal(refund.status, "failed");
  // R$ 40 já devolvidos revertem a fatia; os R$ 60 não devolvidos
  // voltam ao saldo (retenção liberada, sem fingir devolução).
  assert.equal(pool.state.splitReleased, true);
  assert.equal(pool.state.split[0].refunded_amount_minor, "4000");
  assert.equal(pool.state.split[0].refund_pending_amount_minor, "0");
  assert.equal(pool.state.split[0].status, "paid");
  assert.ok(pool.state.webhooks.some(
    (w) => w.type === "charge.partially_refunded"));
});

test("finalize: janela de 24h esgotada vai p/ fila manual sem liberar", async () => {
  const pool = fakePool({ ...baseRefund,
    retry_deadline_at: new Date(Date.now() - 1000) }, baseCharge);
  const { refund } = await finalizeRefund(pool, product, "r1", {
    status: "processing", retryable: true,
    code: "refund_confirmation_pending", providerRefundIds: [],
    providerStatus: null, refundedMinor: 0, providerHttpStatus: 500,
    message: "Sem confirmação.",
  });
  assert.equal(refund.status, "processing");
  assert.ok(refund.manual_queue_at);
  assert.equal(refund.next_attempt_at, null);
  assert.equal(pool.state.splitReleased, false);
  assert.equal(publicRefund(refund).manual_review, true);
});

test("migração 023 idempotente + worker no startup", async () => {
  const sql = await readFile(new URL(
    "../../database/migrations/023_refund_retry.sql", import.meta.url), "utf8");
  for (const col of ["next_attempt_at", "lease_owner", "lease_expires_at",
    "last_error_code", "provider_http_status", "manual_queue_at",
    "provider_refund_details", "provider_idempotency_key", "retry_count",
    "retry_deadline_at"])
    assert.match(sql, new RegExp(`add column if not exists ${col}`), col);
  assert.match(sql, /create index if not exists zp_charge_refunds_retry_due_idx/);
  const index = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
  assert.match(index, /023_refund_retry/);
  assert.match(index, /startRefundRetryWorker/);
  const charges = await readFile(new URL("../src/charges.js", import.meta.url), "utf8");
  assert.match(charges, /for update skip locked/);
  assert.match(charges, /provider\.assertUsable\(product\)/);
});

test("classificação: unknown e awaiting seguem processing", () => {
  assert.equal(classifyProviderRefunds(
    [{ id: "rfd_1", status: "weird_new_status", amount: 10000 }], 10000).status,
    "processing");
  assert.equal(classifyProviderRefunds(
    [{ id: "rfd_1", status: null, amount: 10000 }], 10000).status, "processing");
});
