// Realocação de split (024): contrato, idempotência, plano de
// ajuste (taxa intacta, soma = total), travas de status/KYC e a
// forma da resposta. Sem banco/rede real; a transação e as travas
// são conferidas no código-fonte/migração como nos demais testes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  planSplitReallocation, reallocateRequestHash, reallocateResponse,
  validateReallocateInput,
} from "../src/reallocate-core.js";
import { computeRecipientBalance } from "../src/z2pay-core.js";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const COMPANY2 = "22222222-2222-4222-8222-222222222222";
const AUTO = "33333333-3333-4333-8333-333333333333";
const AUTO2 = "44444444-4444-4444-8444-444444444444";
const body = {
  idempotency_key: "booking-reallocate-123",
  company: { participant_id: COMPANY, recipient_id: "rec_company", amount: 60 },
  autonomous: { participant_id: AUTO, recipient_id: "rec_auto", amount: 35 },
};
const charge = { id: "chg-1", status: "paid", amount_minor: "10000" };
const entries = [
  { beneficiary_type: "company", amount_minor: "7000", participant_id: COMPANY, external_recipient_id: "rec_company", status: "paid" },
  { beneficiary_type: "autonomous", amount_minor: "2500", participant_id: AUTO, external_recipient_id: "rec_auto", status: "paid" },
  { beneficiary_type: "zailom_fee", amount_minor: "500", participant_id: null, external_recipient_id: "rec_owner", status: "paid" },
];
const approved = {
  company: { participantId: COMPANY, kycApproved: true },
  autonomous: { participantId: AUTO, kycApproved: true },
};

test("contrato: reais, autonomous null, chave corpo/header", () => {
  const input = validateReallocateInput(body, null);
  assert.equal(input.company.amountMinor, 6000);
  assert.equal(input.autonomous.amountMinor, 3500);
  assert.equal(validateReallocateInput({ ...body, autonomous: null }).autonomous, null);
  assert.equal(validateReallocateInput(
    { company: body.company, autonomous: null }, "header-key-123").idempotencyKey,
    "header-key-123");
  assert.throws(() => validateReallocateInput(body, "outra-chave-123"),
    (e) => e.code === "invalid_idempotency_key");
  assert.throws(() => validateReallocateInput({ company: body.company }),
    (e) => e.code === "invalid_idempotency_key");
  assert.throws(() => validateReallocateInput({
    ...body, company: { ...body.company, amount: 60.999 } }),
    (e) => e.code === "invalid_amount");
  assert.throws(() => validateReallocateInput({
    ...body, company: { ...body.company, amount: -1 } }),
    (e) => e.code === "invalid_amount");
  assert.throws(() => validateReallocateInput({
    ...body, autonomous: { recipient_id: "rec_auto", amount: 35 } }),
    (e) => e.code === "invalid_recipient");
  assert.throws(() => validateReallocateInput({ ...body, company: null }),
    (e) => e.code === "invalid_split_reallocation");
  // Zero dispensa identificação (não recebe nada, sem KYC).
  const zero = validateReallocateInput({
    idempotency_key: "booking-reallocate-124",
    company: { amount: 0 },
    autonomous: { participant_id: AUTO, recipient_id: "rec_auto", amount: 95 } });
  assert.equal(zero.company.participantId, null);
});

test("hash: replay só com mesmo conteúdo e mesma cobrança", () => {
  const input = validateReallocateInput(body);
  const hash = reallocateRequestHash({ chargeId: "chg-1", ...input });
  assert.equal(hash, reallocateRequestHash({
    chargeId: "chg-1", ...validateReallocateInput(structuredClone(body)) }));
  assert.notEqual(hash, reallocateRequestHash({ chargeId: "chg-2", ...input }));
  assert.notEqual(hash, reallocateRequestHash({ chargeId: "chg-1",
    ...validateReallocateInput({ ...body,
      company: { ...body.company, amount: 61 },
      autonomous: { ...body.autonomous, amount: 34 } }) }));
  assert.notEqual(hash, reallocateRequestHash({ chargeId: "chg-1",
    ...validateReallocateInput({ ...body,
      autonomous: { participant_id: AUTO2, recipient_id: "rec_auto2", amount: 35 } }) }));
});

test("plano: taxa intacta, soma = total, travas de todos os afetados", () => {
  const input = validateReallocateInput({
    idempotency_key: "booking-reallocate-125",
    company: { participant_id: COMPANY2, recipient_id: "rec_company2", amount: 55 },
    autonomous: { participant_id: AUTO2, recipient_id: "rec_auto2", amount: 40 } });
  const plan = planSplitReallocation({
    charge, entries, input,
    recipients: { company: { kycApproved: true }, autonomous: { kycApproved: true } } });
  assert.equal(plan.feeMinor, 500);
  assert.equal(plan.entryStatus, "paid");
  assert.deepEqual(plan.upserts.map((u) => [u.beneficiaryType, u.amount_minor]),
    [["company", 5500], ["autonomous", 4000]]);
  assert.deepEqual(plan.deletes, []);
  assert.equal(plan.previous.company.amount_minor, 7000);
  assert.equal(plan.next.autonomous.participant_id, AUTO2);
  // Quem tinha, quem passa a ter: todos sob a trava anti-saque.
  assert.deepEqual(plan.lockParticipantIds, [COMPANY, COMPANY2, AUTO, AUTO2].sort());
});

test("plano: autonomous null apaga a fatia; empresa pode ir a zero", () => {
  const noAuto = planSplitReallocation({
    charge, entries, recipients: approved,
    input: validateReallocateInput({
      idempotency_key: "booking-reallocate-126",
      company: { participant_id: COMPANY, recipient_id: "rec_company", amount: 95 },
      autonomous: null }) });
  assert.deepEqual(noAuto.deletes, ["autonomous"]);
  assert.equal(noAuto.next.autonomous, null);
  const noCompany = planSplitReallocation({
    charge, entries, recipients: approved,
    input: validateReallocateInput({
      idempotency_key: "booking-reallocate-127",
      company: { participant_id: COMPANY, recipient_id: "rec_company", amount: 0 },
      autonomous: { participant_id: AUTO, recipient_id: "rec_auto", amount: 95 } }) });
  assert.deepEqual(noCompany.deletes, ["company"]);
  assert.equal(noCompany.next.company.amount_minor, 0);
  // Sem fatia prévia do autônomo, criar uma também fecha.
  const created = planSplitReallocation({
    charge,
    entries: [entries[0], entries[2],
      { ...entries[0], amount_minor: "9500" }].filter((e, i) => i > 0),
    recipients: approved, input: validateReallocateInput(body) });
  assert.equal(created.previous.autonomous, null);
  assert.equal(created.upserts.length, 2);
});

test("plano: soma errada, status proibido e divisão inconsistente", () => {
  assert.throws(() => planSplitReallocation({
    charge, entries, recipients: approved,
    input: validateReallocateInput({ ...body,
      company: { ...body.company, amount: 60 },
      autonomous: { ...body.autonomous, amount: 36 } }) }),
    (e) => e.code === "split_mismatch" && /taxa/.test(e.message));
  for (const status of ["refunded", "cancelled", "failed", "expired", "charged_back"])
    assert.throws(() => planSplitReallocation({
      charge: { ...charge, status }, entries, recipients: approved,
      input: validateReallocateInput(body) }),
      (e) => e.code === "split_reallocation_not_allowed" && e.status === 409, status);
  assert.throws(() => planSplitReallocation({
    charge, recipients: approved, input: validateReallocateInput(body),
    entries: entries.map((e) => e.beneficiary_type === "company"
      ? { ...e, amount_minor: "6900" } : e) }),
    (e) => e.code === "split_inconsistent");
  assert.throws(() => planSplitReallocation({
    charge, recipients: approved, input: validateReallocateInput(body),
    entries: entries.map((e) => e.beneficiary_type === "company"
      ? { ...e, status: "pending" } : e) }),
    (e) => e.code === "split_inconsistent");
});

test("plano: pending preserva pending; refund_pending preserva o hold", () => {
  const pending = planSplitReallocation({
    charge: { ...charge, status: "pending" }, recipients: approved,
    entries: entries.map((e) => ({ ...e, status: "pending" })),
    input: validateReallocateInput(body) });
  assert.equal(pending.entryStatus, "pending");
  const held = planSplitReallocation({
    charge, recipients: approved,
    entries: entries.map((e) => ({ ...e, status: "refund_pending" })),
    input: validateReallocateInput(body) });
  assert.equal(held.entryStatus, "refund_pending");
});

test("plano: KYC aprovado obrigatório só de quem recebe > 0", () => {
  assert.throws(() => planSplitReallocation({
    charge, entries, input: validateReallocateInput(body),
    recipients: { company: { kycApproved: true }, autonomous: { kycApproved: false } } }),
    (e) => e.code === "recipient_kyc_not_approved" && e.status === 422);
  assert.throws(() => planSplitReallocation({
    charge, entries, input: validateReallocateInput(body),
    recipients: { company: null, autonomous: { kycApproved: true } } }),
    (e) => e.code === "recipient_not_onboarded");
  // Lado zerado sem KYC não bloqueia o outro lado aprovado.
  const plan = planSplitReallocation({
    charge, entries,
    recipients: { company: { kycApproved: true }, autonomous: null },
    input: validateReallocateInput({
      idempotency_key: "booking-reallocate-128",
      company: { participant_id: COMPANY, recipient_id: "rec_company", amount: 95 },
      autonomous: { participant_id: AUTO, recipient_id: "rec_auto", amount: 0 } }) });
  assert.deepEqual(plan.deletes, ["autonomous"]);
});

test("saldo pode ficar negativo: quem já sacou e perde parte deve", () => {
  // Autônomo tinha 25, sacou 25; realocado p/ 10, saldo = -15.
  const balance = computeRecipientBalance({
    paidSplitMinor: 1000, pendingSplitMinor: 0, refundPendingSplitMinor: 0,
    withdrawals: [{ amountMinor: 2500, status: "paid" }], reserves: [] });
  assert.equal(balance.availableMinor, -1500);
});

test("resposta: reais, divisão nova/anterior e replay marcado", () => {
  const audit = {
    id: "rea-1", idempotency_key: "booking-reallocate-123",
    previous_split: {
      company: { participant_id: COMPANY, recipient_id: "rec_company", amount_minor: 7000 },
      autonomous: { participant_id: AUTO, recipient_id: "rec_auto", amount_minor: 2500 },
      zailom_fee: { amount_minor: 500 } },
    new_split: {
      company: { participant_id: COMPANY, recipient_id: "rec_company", amount_minor: 6000 },
      autonomous: { participant_id: AUTO, recipient_id: "rec_auto", amount_minor: 3500 },
      zailom_fee: { amount_minor: 500 } },
    created_at: "2026-12-29T08:00:00.000Z" };
  const chargeRow = { ...charge, external_reference: "booking-1", currency: "BRL" };
  const applied = reallocateResponse(chargeRow, audit, false);
  assert.equal(applied.split.company.amount, 60);
  assert.equal(applied.split.zailom_fee.amount, 5);
  assert.equal(applied.previous_split.autonomous.amount, 25);
  assert.equal(applied.reallocation.replayed, false);
  assert.equal(reallocateResponse(chargeRow, audit, true).reallocation.replayed, true);
});

test("migração 024 + rota + transação com travas no startup/código", async () => {
  const sql = await readFile(new URL(
    "../../database/migrations/024_charge_split_reallocations.sql", import.meta.url), "utf8");
  assert.match(sql, /create table if not exists public\.zp_charge_split_reallocations/);
  assert.match(sql, /unique \(product_id, environment, idempotency_key\)/);
  assert.match(sql, /new_company_amount_minor \+ new_autonomous_amount_minor/);
  assert.match(sql, /\+ fee_amount_minor = total_amount_minor/);
  const index = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
  assert.match(index, /024_charge_split_reallocations/);
  const charges = await readFile(new URL("../src/charges.js", import.meta.url), "utf8");
  assert.match(charges, /app\.post\("\/v1\/charges\/:id\/reallocate-split"/);
  assert.match(charges, /for update/);
  assert.match(charges, /zp_charge_refunds[\s\S]{0,120}for update/);
  assert.match(charges, /zp_provider_recipients[\s\S]{0,220}for share/);
  assert.match(charges, /pg_advisory_xact_lock\(hashtext\(\$1\)\)[\s\S]{0,80}withdrawal:/);
  assert.match(charges, /on conflict \(charge_id, beneficiary_type\) do update/);
  assert.match(charges, /insert into public\.zp_charge_split_reallocations/);
  // A taxa nunca é alvo de update/delete na realocação.
  const section = charges.slice(charges.indexOf("export async function reallocateSplit"),
    charges.indexOf("export async function registerChargeRoutes"));
  assert.doesNotMatch(section, /beneficiary_type = 'zailom_fee'/);
});
