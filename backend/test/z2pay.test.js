// Testes puros da ligação Z2PAY: node --test (sem banco/rede real).
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateChargeInput } from "../src/charges-core.js";
import {
  assertRecipientApproved, assertReserveAllowed, assertWithdrawalAllowed,
  buildSplitConfig, buildTransactionPayload, computeRecipientBalance,
  mapRecipientStatus, mapTransactionResponse, mapZ2PayWebhookEvent, normalizeRecipientPixKey, salaryExecutionDecision,
  z2payEnvironmentDecision,
} from "../src/z2pay-core.js";
import { getChargeProvider } from "../src/providers/charge-provider.js";

const input = () => validateChargeInput({
  external_reference: "booking-123e4567-e89b-12d3-a456-426614174000",
  amount: 100, currency: "BRL", method: "PIX",
  description: "Agendamento online",
  payer: { name: "Cliente", email: "c@example.com", cpf_cnpj: "529.982.247-25" },
  recipients: {
    company_account_id: "11111111-1111-4111-8111-111111111111",
    autonomous_account_id: "22222222-2222-4222-8222-222222222222",
    company_pix_key: "empresa@example.com", autonomous_pix_key: "11999990000",
  },
  split: { autonomous_amount: 90, company_amount: 5, zailom_fee_amount: 5, autonomous_share_pct: 90 },
});

test("KYC: só active/aprovado é destino de split", () => {
  assert.equal(mapRecipientStatus("active"), "approved");
  assert.equal(mapRecipientStatus("awaiting_liveness"), "action_required");
  assert.equal(mapRecipientStatus("new"), "pending");
  assert.equal(mapRecipientStatus("refused"), "rejected");
  assert.throws(
    () => assertRecipientApproved({ externalRecipientId: "rec_x", providerStatus: "pending", kycStatus: "pending" }, "company"),
    (e) => e.code === "recipient_kyc_not_approved" && e.status === 422);
  assert.throws(
    () => assertRecipientApproved(null, "autonomous"),
    (e) => e.code === "recipient_not_onboarded");
  // Active+approved gravados à mão, sem prova, não aprovam.
  assert.throws(() =>
    assertRecipientApproved({ externalRecipientId: "rec_x", providerStatus: "active", kycStatus: "approved" }, "company"),
    (e) => e.code === "recipient_kyc_not_approved");
  assert.doesNotThrow(() =>
    assertRecipientApproved({ externalRecipientId: "rec_x", providerStatus: "active", kycStatus: "approved",
      kycVerifiedAt: new Date(), kycVerificationSource: "z2pay_sync",
      kycEnvironment: "sandbox" }, "company", "sandbox"));
});

test("split fixed em centavos: owner sempre, um liable, processingFee", () => {
  const { config, adjustmentMinor } = buildSplitConfig({
    slices: [
      { beneficiaryType: "company", recipientId: "rec_company", amountMinor: 500 },
      { beneficiaryType: "autonomous", recipientId: "rec_auto", amountMinor: 9000 },
    ],
    owner: { recipientId: "rec_owner", amountMinor: 500 },
    amountMinor: 10000,
  });
  assert.equal(adjustmentMinor, 0);
  assert.equal(config.reduce((s, i) => s + i.value, 0), 10000);
  assert.ok(config.every((i) => i.valueType === "fixed" && i.type === "sale" && i.processingFee));
  assert.deepEqual(config.filter((i) => i.liable).map((i) => i.recipientId), ["rec_company"]);
  assert.ok(config.some((i) => i.recipientId === "rec_owner" && i.value === 500));

  // Taxa zero: owner entra com 1 centavo da maior fatia (auditável).
  const zero = buildSplitConfig({
    slices: [{ beneficiaryType: "autonomous", recipientId: "rec_auto", amountMinor: 10000 }],
    owner: { recipientId: "rec_owner", amountMinor: 0 },
    amountMinor: 10000,
  });
  assert.equal(zero.adjustmentMinor, 1);
  assert.equal(zero.config.reduce((s, i) => s + i.value, 0), 10000);
  assert.deepEqual(zero.config.filter((i) => i.liable).map((i) => i.recipientId), ["rec_auto"]);
});

test("payload da transação conforme doc (PIX, centavos, referenceCode)", () => {
  const { config } = buildSplitConfig({
    slices: [{ beneficiaryType: "company", recipientId: "rec_company", amountMinor: 9500 }],
    owner: { recipientId: "rec_owner", amountMinor: 500 },
    amountMinor: 10000,
  });
  const payload = buildTransactionPayload({ input: input(), splitConfig: config, chargeId: "chg-1" });
  assert.equal(payload.referenceCode, "booking-123e4567-e89b-12d3-a456-426614174000");
  assert.equal(payload.additionalInfo.zailomChargeId, "chg-1");
  assert.deepEqual(payload.items, [{ description: "Agendamento online", quantity: 1, amount: 10000 }]);
  assert.equal(payload.payments[0].paymentMethod, "pix");
  assert.equal(payload.payments[0].amount, 10000);
  assert.equal(payload.payments[0].split, config);
  assert.deepEqual(payload.customer, {
    name: "Cliente", email: "c@example.com", document: "52998224725",
    documentType: "cpf", type: "individual",
  });
  const card = input(); card.method = "CREDIT_CARD";
  assert.throws(
    () => buildTransactionPayload({ input: card, splitConfig: config, chargeId: "x" }),
    (e) => e.code === "card_required");
});

test("ambiente: sandbox não vaza p/ produção e vice-versa", () => {
  const sandboxEnv = {
    Z2PAY_ENABLED: "true", Z2PAY_ENVIRONMENT: "sandbox",
    Z2PAY_API_KEY: "k", Z2PAY_API_BASE_URL: "https://api.sandbox.z2pay.com/v1",
    ZAILOM_PAY_CHARGE_PROVIDER: "z2pay",
  };
  assert.ok(z2payEnvironmentDecision("sandbox", sandboxEnv).ok);
  assert.ok(!z2payEnvironmentDecision("production", sandboxEnv).ok);
  const prodEnv = {
    ...sandboxEnv, Z2PAY_ENVIRONMENT: "production",
    Z2PAY_API_BASE_URL: "https://api.z2pay.com/v1",
  };
  assert.ok(z2payEnvironmentDecision("production", prodEnv).ok);
  assert.ok(!z2payEnvironmentDecision("sandbox", prodEnv).ok);
  assert.ok(!z2payEnvironmentDecision("production",
    { ...prodEnv, ZAILOM_PAY_CHARGE_PROVIDER: "sandbox" }).ok);
});

test("saldo: divisões pagas menos saques vivos; estorno pode negativar", () => {
  const balance = computeRecipientBalance({
    paidSplitMinor: 9000, pendingSplitMinor: 1000,
    withdrawals: [
      { amountMinor: 5000, status: "paid" },
      { amountMinor: 1000, status: "requested" },
      { amountMinor: 2000, status: "failed" },
      { amountMinor: 500, status: "cancelled" },
    ],
  });
  assert.equal(balance.withdrawnMinor, 6000);
  assert.equal(balance.availableMinor, 3000);
  const negative = computeRecipientBalance({
    paidSplitMinor: 0, withdrawals: [{ amountMinor: 5000, status: "paid" }],
  });
  assert.equal(negative.availableMinor, -5000);
});

test("saque: trava sem KYC, sem saldo e chave de outro titular", () => {
  const base = {
    kycApproved: true, amountMinor: 1000, availableMinor: 3000,
    pixKey: "empresa@example.com", pixKeyType: "email",
    registeredPixKey: "empresa@example.com", registeredPixKeyType: "email",
    holderDocument: "11222333000181",
  };
  assert.deepEqual(assertWithdrawalAllowed(base),
    { pixKeyType: "email", pixKey: "empresa@example.com" });
  assert.throws(() => assertWithdrawalAllowed({ ...base, kycApproved: false }),
    (e) => e.code === "recipient_kyc_not_approved");
  assert.throws(() => assertWithdrawalAllowed({ ...base, amountMinor: 3001 }),
    (e) => e.code === "insufficient_balance");
  assert.throws(() => assertWithdrawalAllowed({ ...base, pixKey: "outra@example.com" }),
    (e) => e.code === "pix_key_mismatch");
  assert.throws(() => assertWithdrawalAllowed({
    ...base, registeredPixKey: null, registeredPixKeyType: null,
  }), (e) => e.code === "pix_key_not_registered");
  // Sem cadastro, chave CPF/CNPJ do próprio titular passa.
  assert.deepEqual(assertWithdrawalAllowed({
    ...base, pixKey: "11.222.333/0001-81", pixKeyType: "cnpj",
    registeredPixKey: null, registeredPixKeyType: null,
  }), { pixKeyType: "cnpj", pixKey: "11222333000181" });
});

test("webhook mapping: transação, recebedor e saque", () => {
  assert.deepEqual(mapZ2PayWebhookEvent({
    type: "transaction.paid", data: { id: "txn_1", amount: 10000 },
  }), { kind: "charge", providerChargeId: "txn_1", toStatus: "paid", amountMinor: 10000 });
  assert.equal(mapZ2PayWebhookEvent({
    type: "transaction.refunded", data: { id: "txn_1" },
  }).toStatus, "refunded");
  assert.deepEqual(mapZ2PayWebhookEvent({
    type: "refund.refunded", data: { id: "rfd_1", transactionId: "txn_1", amount: 10000, status: "refunded" },
  }), { kind: "refund", providerChargeId: "txn_1", refundStatus: "refunded",
        providerRefundId: "rfd_1", providerStatus: "refunded", amountMinor: 10000 });
  assert.deepEqual(mapZ2PayWebhookEvent({
    type: "recipient.approved", data: { id: "rec_1", status: "active" },
  }), { kind: "recipient", externalRecipientId: "rec_1", providerStatus: "active", kycStatus: "approved", kycProof: true });
  assert.equal(mapZ2PayWebhookEvent({
    type: "recipient.contract_signed", data: { id: "rec_1" },
  }).contractSignatureRequired, false);
  assert.deepEqual(mapZ2PayWebhookEvent({
    type: "withdrawal.paid", data: { id: "wdr_1" },
  }), { kind: "withdrawal", providerWithdrawalId: "wdr_1", toStatus: "paid" });
  assert.equal(mapZ2PayWebhookEvent({
    type: "withdrawal.rejected", data: { id: "wdr_1" },
  }).toStatus, "failed");
  assert.equal(mapZ2PayWebhookEvent({ type: "customer.created", data: { id: "cust_1" } }).kind, "ignore");
});

test("provider z2pay: owner + transação com split; estorno idempotente", async () => {
  const calls = [];
  const request = async (args) => {
    calls.push(args);
    if (args.path === "/recipients/owner")
      return { status: 200, data: { id: "rec_owner", status: "active", role: "owner" } };
    if (args.path === "/transactions")
      return { status: 201, data: {
        id: "txn_1", status: "waiting_payment", amount: 10000,
        payments: [{ id: "pay_1", paymentMethod: "pix", status: "waiting_payment",
                     pixCopyPaste: "000201...", pixUrl: "https://pix.z2pay.com/qr.png" }],
      } };
    if (args.path === "/transactions/txn_1/refund")
      return { status: 200, data: { refunds: [{ id: "rfd_1", status: "refunded", amount: 10000 }] } };
    throw new Error("chamada inesperada " + args.path);
  };
  const env = {
    ZAILOM_PAY_CHARGE_PROVIDER: "z2pay", Z2PAY_ENABLED: "true",
    Z2PAY_ENVIRONMENT: "sandbox", Z2PAY_API_KEY: "k",
    Z2PAY_API_BASE_URL: "https://api.sandbox.z2pay.com/v1",
  };
  const provider = getChargeProvider(env, { request });
  provider.assertUsable({ environment: "sandbox" });
  assert.throws(() => provider.assertUsable({ environment: "production" }),
    (e) => e.code === "charge_provider_not_ready");
  const created = await provider.createCharge({
    chargeId: "chg-1", input: input(),
    recipients: {
      company: { participantId: "p1", externalRecipientId: "rec_company", providerStatus: "active", kycStatus: "approved", kycVerifiedAt: new Date(), kycVerificationSource: "z2pay_webhook", kycEnvironment: "sandbox", productEnvironment: "sandbox" },
      autonomous: { participantId: "p2", externalRecipientId: "rec_auto", providerStatus: "active", kycStatus: "approved", kycVerifiedAt: new Date(), kycVerificationSource: "z2pay_webhook", kycEnvironment: "sandbox", productEnvironment: "sandbox" },
    },
  });
  assert.equal(created.providerChargeId, "txn_1");
  assert.equal(created.pixPayload, "000201...");
  const txnCall = calls.find((c) => c.path === "/transactions");
  assert.equal(txnCall.idempotencyKey, "booking-123e4567-e89b-12d3-a456-426614174000");
  assert.equal(txnCall.body.payments[0].split.reduce((s, i) => s + i.value, 0), 10000);
  assert.ok(txnCall.body.payments[0].split.some((i) => i.recipientId === "rec_owner"));
  const refund = await provider.refundCharge({
    charge: { id: "chg-1", provider_charge_id: "txn_1", amount_minor: "10000" },
    idempotencyKey: "refund:chg-1",
  });
  assert.equal(refund.status, "refunded");
  assert.equal(refund.refunded, true);
  assert.deepEqual(refund.providerRefundIds, ["rfd_1"]);
  assert.equal(refund.refundedMinor, 10000);
  const refundCall = calls.find((c) => c.path.endsWith("/refund"));
  assert.equal(refundCall.idempotencyKey, "refund:chg-1");
  assert.ok(refundCall.body.reason.length > 0);
});

test("provider z2pay recusa split p/ recebedor sem KYC aprovado", async () => {
  const provider = getChargeProvider({
    ZAILOM_PAY_CHARGE_PROVIDER: "z2pay", Z2PAY_ENABLED: "true",
    Z2PAY_ENVIRONMENT: "sandbox", Z2PAY_API_KEY: "k",
    Z2PAY_API_BASE_URL: "https://api.sandbox.z2pay.com/v1",
  }, { request: async () => { throw new Error("não deveria chamar a Z2PAY"); } });
  await assert.rejects(
    provider.createCharge({
      chargeId: "chg-1", input: input(),
      recipients: {
        company: { participantId: "p1", externalRecipientId: "rec_company", providerStatus: "pending", kycStatus: "pending" },
        autonomous: { participantId: "p2", externalRecipientId: "rec_auto", providerStatus: "active", kycStatus: "approved", kycVerifiedAt: new Date(), kycVerificationSource: "z2pay_webhook", kycEnvironment: "sandbox", productEnvironment: "sandbox" },
      },
    }),
    (e) => e.code === "recipient_kyc_not_approved");
});

test("carteira: reserva de salário sai do disponível; saque só do não reservado", () => {
  const balance = computeRecipientBalance({
    paidSplitMinor: 100000,
    withdrawals: [{ amountMinor: 10000, status: "paid" }],
    reserves: [
      { amountMinor: 60000, status: "active" },   // salário reservado
      { amountMinor: 5000, status: "consumed" },  // salário já pago
      { amountMinor: 7000, status: "released" },  // liberada: não debita
    ],
  });
  assert.equal(balance.grossAvailableMinor, 85000);
  assert.equal(balance.reservedMinor, 60000);
  assert.equal(balance.availableMinor, 25000);
  // Saque acima do disponível não reservado é recusado mesmo cabendo no bruto.
  assert.throws(() => assertWithdrawalAllowed({
    kycApproved: true, amountMinor: 25001,
    availableMinor: balance.availableMinor,
    pixKey: "empresa@example.com", pixKeyType: "email",
    registeredPixKey: "empresa@example.com", registeredPixKeyType: "email",
    holderDocument: "11222333000181",
  }), (e) => e.code === "insufficient_balance");
  assert.throws(() => assertReserveAllowed({
    kycApproved: true, amountMinor: 25001, availableMinor: balance.availableMinor,
  }), (e) => e.code === "insufficient_balance");
  assert.throws(() => assertReserveAllowed({
    kycApproved: false, amountMinor: 100, availableMinor: balance.availableMinor,
  }), (e) => e.code === "recipient_kyc_not_approved");
});

test("salário a terceiro: z2pay recusa documentada; sandbox simula", () => {
  assert.deepEqual(salaryExecutionDecision("sandbox", "sandbox"),
    { ok: true, simulated: true });
  const refused = salaryExecutionDecision("z2pay", "sandbox");
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "salary_transfer_not_available");
  assert.equal(salaryExecutionDecision("sandbox", "production").ok, false);
  assert.equal(salaryExecutionDecision("z2pay", "production").ok, false);
});

test("cadastro: tipo da chave PIX deriva do documento e exige mesmo titular", () => {
  assert.deepEqual(normalizeRecipientPixKey({
    document: "12345678909", pixKey: "123.456.789-09", pixKeyType: "cnpj",
  }), { pixKey: "12345678909", pixKeyType: "cpf" });
  assert.deepEqual(normalizeRecipientPixKey({
    document: "12345678000190", pixKey: "12345678000190", pixKeyType: "cpf",
  }), { pixKey: "12345678000190", pixKeyType: "cnpj" });
  assert.throws(() => normalizeRecipientPixKey({
    document: "12345678909", pixKey: "98765432100", pixKeyType: "cpf",
  }), (e) => e.code === "pix_key_mismatch");
  assert.deepEqual(normalizeRecipientPixKey({
    document: "12345678909", pixKey: "Titular@Exemplo.com", pixKeyType: "email",
  }), { pixKey: "titular@exemplo.com", pixKeyType: "email" });
});

test("sandbox Z2PAY instant: Pix nasce paid sem QR/payload (não é mock)", () => {
  // Liquidação instant (padrão do sandbox Z2PAY): POST /transactions
  // já devolve paid e pixUrl/pixCopyPaste nulos. O mapeamento só
  // repassa; quem decide é o provedor. Em manual/auto/produção vem
  // waiting_payment com QR (teste do provider acima).
  const mapped = mapTransactionResponse({
    id: "txn_1", status: "paid", amount: 6000,
    payments: [{ id: "pay_1", paymentMethod: "pix", status: "paid",
                 pixUrl: null, pixCopyPaste: null }],
  });
  assert.equal(mapped.providerStatus, "paid");
  assert.equal(mapped.providerPaymentId, "pay_1");
  assert.equal(mapped.pixQrCode, null);
  assert.equal(mapped.pixPayload, null);
});
