// KYC com prova Z2PAY, trava de dados e saldo específico.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assertRecipientApproved, changedRecipientFields, isRecipientKycApproved, kycApprovalView,
  mapRecipientStatus, mapZ2PayWebhookEvent, recipientApprovalProven,
  recipientBalanceStatus, z2payProofEnvironment,
} from "../src/z2pay-core.js";
import { providerSyncError } from "../src/product-recipients.js";

const proven = (environment = "production") => ({
  externalRecipientId: "rec_1", providerStatus: "active",
  kycStatus: "approved", kycVerifiedAt: new Date(),
  kycVerificationSource: "z2pay_webhook", kycEnvironment: environment,
});

test("KYC: sinônimo genérico/manual/sandbox simulado não aprova real", () => {
  for (const status of ["approved", "verified", "completed", "simulated"])
    assert.equal(mapRecipientStatus(status), null, status);
  assert.equal(mapRecipientStatus("active"), "approved");
  // Gravado approved sem prova (manual/painel) não vale.
  assert.equal(isRecipientKycApproved({
    externalRecipientId: "rec_1", providerStatus: "active",
    kycStatus: "approved" }, "production"), false);
  // Fonte manual não vale mesmo com data/ambiente.
  assert.equal(isRecipientKycApproved({
    ...proven(), kycVerificationSource: "manual" }, "production"), false);
  // Prova de sandbox não aprova produção, e vice-versa.
  assert.equal(isRecipientKycApproved(proven("sandbox"), "production"), false);
  assert.equal(isRecipientKycApproved(proven("production"), "sandbox"), false);
  assert.equal(isRecipientKycApproved(proven("sandbox"), "sandbox"), true);
  assert.throws(
    () => assertRecipientApproved(proven("sandbox"), "company", "production"),
    (e) => e.code === "recipient_kyc_not_approved");
});

test("KYC: prova exige active + análise encerrada + sem pendência bloqueante", () => {
  assert.equal(recipientApprovalProven({ status: "active", analysisComplete: true }), true);
  assert.equal(recipientApprovalProven({ status: "active", analysisComplete: false }), false);
  assert.equal(recipientApprovalProven({ status: "pending" }), false);
  assert.equal(recipientApprovalProven({
    status: "active",
    pendencies: [{ code: "selfie_missing", severity: "blocking", status: "open" }],
  }), false);
  assert.equal(recipientApprovalProven({
    status: "active", pendenciesSummary: { open: 1, blocking: 1, warning: 0 },
  }), false);
  // Webhook approved sem prova no payload fica em análise.
  const unproven = mapZ2PayWebhookEvent({
    type: "recipient.approved",
    data: { id: "rec_1", status: "pending", analysisComplete: false },
  });
  assert.equal(unproven.kycStatus, "under_review");
  assert.equal(unproven.kycProof, false);
  const updated = mapZ2PayWebhookEvent({
    type: "recipient.updated",
    data: { id: "rec_1", status: "active", analysisComplete: false },
  });
  assert.equal(updated.kycStatus, "under_review");
  assert.equal(updated.kycProof, false);
});

test("KYC: ambiente da prova exige host coerente", () => {
  assert.equal(z2payProofEnvironment({
    Z2PAY_ENVIRONMENT: "sandbox",
    Z2PAY_API_BASE_URL: "https://api.sandbox.z2pay.com/v1" }), "sandbox");
  assert.equal(z2payProofEnvironment({
    Z2PAY_ENVIRONMENT: "production",
    Z2PAY_API_BASE_URL: "https://api.sandbox.z2pay.com/v1" }), null);
  assert.equal(z2payProofEnvironment({
    Z2PAY_ENVIRONMENT: "production",
    Z2PAY_API_BASE_URL: "https://api.z2pay.com/v1" }), "production");
});

test("trava de dados: igual reenvia, diferente lista só campos", () => {
  const current = {
    document: "11222333000181", recipientName: "Empresa Exemplo",
    email: "a@example.com", phone: "11999990000",
    pixKey: "11222333000181", pixKeyType: "cnpj",
  };
  assert.deepEqual(changedRecipientFields(current, {
    document: "11.222.333/0001-81", recipientName: " empresa   exemplo ",
    email: "A@example.com" }), []);
  assert.deepEqual(changedRecipientFields(current, {
    email: "b@example.com", pixKey: "outra@example.com" }),
    ["email", "pixKey"]);
  // Campo omitido não é mudança.
  assert.deepEqual(changedRecipientFields(current, {}), []);
});

test("saldo: motivo específico em vez de erro genérico", () => {
  assert.equal(recipientBalanceStatus(null, "production"),
    "recipient_not_onboarded");
  assert.equal(recipientBalanceStatus(
    { externalRecipientId: "rec_1", kycStatus: "pending" }, "production"),
    "recipient_kyc_not_approved");
  assert.equal(recipientBalanceStatus(proven("sandbox"), "production"),
    "recipient_kyc_not_approved");
  assert.equal(recipientBalanceStatus(proven(), "production"), "ok");
});

test("KYC sandbox: aprovação automática é de teste, sem prova gera link", () => {
  const sandbox = kycApprovalView(proven("sandbox"), "sandbox");
  assert.equal(sandbox.kycApproved, true);
  assert.equal(sandbox.testApproval, true);
  assert.equal(sandbox.simulation, false);
  assert.equal(sandbox.kycLinkRequired, false);
  // A mesma prova em produção não aprova e exige link/documento.
  const prod = kycApprovalView(proven("sandbox"), "production");
  assert.equal(prod.kycApproved, false);
  assert.equal(prod.testApproval, false);
  assert.equal(prod.kycLinkRequired, true);
  // Aprovado gravado sem prova (sem documento/sync) exige link.
  const unproven = kycApprovalView(
    { externalRecipientId: "rec_1", providerStatus: "active", kycStatus: "approved" },
    "production");
  assert.equal(unproven.kycApproved, false);
  assert.equal(unproven.kycLinkRequired, true);
});

test("sync/kyc-link: erro do provedor vira causa específica, nunca genérico", () => {
  assert.equal(providerSyncError({ code: "Z2PAY_DISABLED" }).code, "z2pay_not_configured");
  assert.equal(providerSyncError({ code: "Z2PAY_NOT_CONFIGURED" }).http, 503);
  assert.equal(providerSyncError({ status: 401 }).code, "z2pay_auth_failed");
  assert.equal(providerSyncError({ status: 404 }).code, "recipient_not_found_at_provider");
  assert.match(providerSyncError({ status: 500 }).message, /HTTP 500/);
  assert.match(providerSyncError(new Error("fetch failed")).message, /falar com a Z2PAY/);
});
