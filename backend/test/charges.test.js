// Testes puros do contrato Booking x Pay: node --test (sem banco/rede).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildWebhookEvent, canTransition, chargeRequestHash, idempotencyDecision,
  publicCharge, refundReversal, signWebhookBody, splitEntries, toMinor,
  validateChargeInput, verifyWebhookSignature,
} from "../src/charges-core.js";
import { getChargeProvider } from "../src/providers/charge-provider.js";

const validBody = () => ({
  external_reference: "booking-123e4567-e89b-12d3-a456-426614174000",
  amount: 100.0, currency: "BRL", method: "PIX",
  description: "Agendamento online",
  payer: { name: "Cliente", email: "c@example.com", cpf_cnpj: "529.982.247-25" },
  recipients: {
    company_account_id: null, autonomous_account_id: null,
    company_pix_key: "empresa@example.com", autonomous_pix_key: "11999990000",
  },
  split: { autonomous_amount: 95.0, company_amount: 5.0, zailom_fee_amount: 0, autonomous_share_pct: 95 },
  return_url: "https://booking.zailom.com",
  metadata: { company_id: "c1", booking_id: "b1", employee_id: "e1" },
});

test("divisão soma = total, em centavos", () => {
  const input = validateChargeInput(validBody());
  assert.equal(input.amountMinor, 10000);
  const entries = splitEntries(input);
  assert.equal(entries.reduce((sum, e) => sum + e.amountMinor, 0), input.amountMinor);
  assert.deepEqual(entries.map((e) => e.beneficiaryType), ["company", "autonomous"]);
});

test("divisão que não fecha é recusada", () => {
  const body = validBody();
  body.split.company_amount = 4.99;
  assert.throws(() => validateChargeInput(body), /não fecha/);
});

test("valores com mais de 2 casas / negativos são recusados", () => {
  assert.equal(toMinor(10.999), null);
  assert.equal(toMinor(-1), null);
  assert.equal(toMinor(0.1 + 0.2), 30);
});

test("sem chave PIX nem conta, cobrança é bloqueada (nunca reter)", () => {
  const noCompany = validBody();
  noCompany.recipients.company_pix_key = null;
  assert.throws(() => validateChargeInput(noCompany),
    (e) => e.code === "company_pix_key_missing" && e.status === 422);
  const noAutonomous = validBody();
  noAutonomous.recipients.autonomous_pix_key = "";
  assert.throws(() => validateChargeInput(noAutonomous),
    (e) => e.code === "autonomous_pix_key_missing");
  // Conta no Pay substitui a chave; parte zero não exige destino.
  const withAccount = validBody();
  withAccount.recipients.company_pix_key = null;
  withAccount.recipients.company_account_id = "acc_1";
  assert.ok(validateChargeInput(withAccount));
  // Contrato atual do Booking: participant/recipient substituem account.
  const withParticipant = validBody();
  withParticipant.recipients.company_pix_key = null;
  withParticipant.recipients.company_participant_id = "participant-1";
  withParticipant.recipients.company_recipient_id = "rec_1";
  const participantInput = validateChargeInput(withParticipant);
  assert.equal(participantInput.recipients.company_participant_id, "participant-1");
  assert.equal(participantInput.recipients.company_recipient_id, "rec_1");
  assert.equal(splitEntries(participantInput)[0].accountId, "rec_1");
  const noSplit = validBody();
  noSplit.split = { autonomous_amount: 0, company_amount: 100, zailom_fee_amount: 0 };
  noSplit.recipients.autonomous_pix_key = null;
  assert.ok(validateChargeInput(noSplit));
});

test("idempotência: mesmo conteúdo repete, conteúdo diferente conflita", () => {
  const hash = chargeRequestHash(validateChargeInput(validBody()));
  assert.equal(idempotencyDecision(null, hash), "create");
  assert.equal(idempotencyDecision(hash, hash), "replay");
  const changed = validBody(); changed.amount = 101;
  changed.split.company_amount = 6;
  const other = chargeRequestHash(validateChargeInput(changed));
  assert.equal(idempotencyDecision(hash, other), "conflict");
});

test("assinatura HMAC do webhook (sha256=<hex do corpo cru>)", () => {
  const secret = "segredo-de-teste";
  const event = buildWebhookEvent({
    eventId: "evt_1",
    charge: {
      id: "chg_1", external_reference: "booking-x", status: "paid",
      amount_minor: "10000", paid_at: "2026-12-23T00:00:00Z",
    },
  });
  assert.equal(event.type, "charge.paid");
  assert.equal(event.charge.amount, 100);
  const raw = JSON.stringify(event);
  const header = signWebhookBody(raw, secret);
  assert.match(header, /^sha256=[0-9a-f]{64}$/);
  assert.ok(verifyWebhookSignature(raw, header, secret));
  assert.ok(!verifyWebhookSignature(raw + " ", header, secret));
  assert.ok(!verifyWebhookSignature(raw, header, "outro-segredo"));
  assert.ok(!verifyWebhookSignature(raw, null, secret));
});

test("estorno reverte a divisão inteira", () => {
  const input = validateChargeInput(validBody());
  const reversal = refundReversal(splitEntries(input));
  assert.ok(reversal.every((e) => e.status === "reversed"));
  assert.equal(reversal.reduce((sum, e) => sum + e.amountMinor, 0), input.amountMinor);
  assert.ok(canTransition("paid", "refunded"));
  assert.ok(!canTransition("pending", "refunded"));
  assert.ok(canTransition("paid", "paid")); // reaplicação idempotente
});

test("sandbox é determinístico e recusa chave live; z2pay sem config recusa", async () => {
  const sandbox = getChargeProvider({ ZAILOM_PAY_CHARGE_PROVIDER: "sandbox" });
  const input = validateChargeInput(validBody());
  const a = await sandbox.createCharge({
    chargeId: "id-1", input, checkoutToken: "tok", apiPublicUrl: "https://api-pay.zailom.com",
  });
  const b = await sandbox.createCharge({
    chargeId: "id-1", input, checkoutToken: "tok", apiPublicUrl: "https://api-pay.zailom.com",
  });
  assert.deepEqual(a, b);
  assert.match(a.pixPayload, /^SANDBOX-PIX-/);
  assert.throws(() => sandbox.assertUsable({ environment: "production" }),
    (e) => e.code === "charge_provider_not_ready");
  const z2pay = getChargeProvider({ ZAILOM_PAY_CHARGE_PROVIDER: "z2pay" });
  assert.throws(() => z2pay.assertUsable({ environment: "sandbox" }),
    (e) => e.code === "charge_provider_not_ready" && e.status === 503);
  assert.throws(() => z2pay.assertUsable({ environment: "production" }),
    (e) => e.code === "charge_provider_not_ready" && e.status === 503);
});

test("resposta pública não vaza chave PIX nem pagador", () => {
  const pub = publicCharge({
    id: "id-1", external_reference: "booking-x", status: "pending",
    amount_minor: "10000", currency: "BRL", method: "PIX",
    checkout_url: "https://x", pix_payload: "p", created_at: new Date(),
  });
  assert.equal(pub.amount, 100);
  assert.ok(!("recipients" in pub) && !("payer" in pub));
});
