// Zailom Pay — provedor de cobrança atrás de uma interface única.
//
// Modos (env ZAILOM_PAY_CHARGE_PROVIDER):
// - "sandbox" (padrão): determinístico, sem dinheiro real. Só aceita
//   chave de produto de ambiente sandbox (zpk_test_...); chave live é
//   recusada para nunca "confirmar" pagamento fictício em produção.
// - "z2pay": gateway real conforme docs.z2pay.com. O cliente paga a
//   transação na conta Z2PAY da plataforma (POST /transactions) com
//   split inline em centavos entre recebedores KYC aprovados
//   (empresa/autônomo) e o titular (owner, taxa Zailom). Saldo de
//   cada recebedor sai por saque (POST /withdrawals, ver
//   recipients-balance.js). Sandbox: api.sandbox.z2pay.com/v1 com
//   x-api-key; produção só com Z2PAY_ENVIRONMENT=production +
//   provider z2pay + base de produção. Nunca primeiro teste com
//   dinheiro real: homologar no sandbox antes (docs/z2pay-homologacao.md).
import { createHash } from "node:crypto";
import { ChargeError, fromMinor } from "../charges-core.js";
import {
  assertRecipientApproved, buildSplitConfig, buildTransactionPayload,
  mapTransactionResponse, z2payEnvironmentDecision,
} from "../z2pay-core.js";
import { z2payRequest } from "./z2pay.js";
import { maskSavedCard } from "../saved-cards-core.js";
import {
  classifyProviderRefunds, extractProviderRefunds,
} from "../refunds-core.js";

const sha = (v) => createHash("sha256").update(v).digest("hex");
const notReady = () => new ChargeError(
  "Pagamento online indisponível no momento. Tente novamente mais tarde.",
  503, "charge_provider_not_ready");

function sandboxProvider() {
  return {
    code: "sandbox",
    simulated: true,
    assertUsable(product) {
      if (product.environment === "production") throw notReady();
    },
    async createCharge({ chargeId, input, checkoutToken, apiPublicUrl }) {
      const base = (apiPublicUrl ?? "").replace(/\/$/, "");
      const checkoutUrl = `${base}/v1/charges/${chargeId}/checkout?token=${checkoutToken}`;
      const digest = sha(input.externalReference).slice(0, 32);
      return {
        providerChargeId: `sbx_${digest}`,
        providerPaymentId: null,
        providerStatus: "waiting_payment",
        checkoutUrl,
        // Copia-e-cola fictício e determinístico, marcado como sandbox.
        pixPayload: input.method === "PIX"
          ? `SANDBOX-PIX-${digest}-${fromMinor(input.amountMinor).toFixed(2)}` : null,
        pixQrCode: null,
        bankSlipUrl: input.method === "BOLETO" ? checkoutUrl : null,
        // Simulado: nenhum cartão real é salvo/cobrado; o crd_ fictício
        // só mantém a forma da resposta p/ teste do Booking.
        savedCard: input.card?.card_id
          ? { id: input.card.card_id, brand: null, last4: null,
              holder_name: null, exp_month: null, exp_year: null, status: "active" }
          : input.card?.save
            ? { id: `crd_sandbox_${sha(`${input.card.external_customer_id}:${input.card.token}`).slice(0, 24)}`,
                brand: null, last4: null, holder_name: null,
                exp_month: null, exp_year: null, status: "active" }
            : null,
        splitEntries: null, // divisão do contrato, sem ajuste
      };
    },
    async refundCharge({ charge, amountMinor }) {
      // Sandbox confirma exatamente o valor pedido (integral ou
      // parcial), sem dinheiro real.
      return {
        status: "refunded", refunded: true, pending: false, simulated: true,
        providerRefundIds: [], providerStatus: "refunded",
        refundedMinor: Number(amountMinor ?? charge.amount_minor ?? 0),
        code: null, providerHttpStatus: null,
        message: "Estorno concluído no sandbox (simulado, sem dinheiro real).",
      };
    },
    async fetchRefundStatus() {
      return {
        status: "refunded", refunded: true, pending: false, simulated: true,
        providerRefundIds: [], providerStatus: "refunded",
        refundedMinor: null, code: null, message: null, providerHttpStatus: null,
      };
    },
  };
}

function z2payProvider(env, deps) {
  const request = deps.request ??
    ((args) => z2payRequest({ ...args, env, fetchImpl: deps.fetchImpl }));
  return {
    code: "z2pay",
    simulated: false,
    assertUsable(product) {
      if (!z2payEnvironmentDecision(product.environment, env).ok) throw notReady();
    },
    /**
     * recipients resolvidos por charges.js:
     * { company: {participantId, externalRecipientId, providerStatus, kycStatus} | null,
     *   autonomous: idem }
     * Sem KYC aprovado (status active) não é destino de split.
     */
    async createCharge({ chargeId, input, recipients, paymentCustomer = null }) {
      const slices = [];
      if (input.splitMinor.company > 0) {
        assertRecipientApproved(recipients?.company, "company", recipients?.company?.productEnvironment ?? null);
        slices.push({
          beneficiaryType: "company",
          participantId: recipients.company.participantId ?? null,
          recipientId: recipients.company.externalRecipientId,
          amountMinor: input.splitMinor.company,
        });
      }
      if (input.splitMinor.autonomous > 0) {
        assertRecipientApproved(recipients?.autonomous, "autonomous", recipients?.autonomous?.productEnvironment ?? null);
        slices.push({
          beneficiaryType: "autonomous",
          participantId: recipients.autonomous.participantId ?? null,
          recipientId: recipients.autonomous.externalRecipientId,
          amountMinor: input.splitMinor.autonomous,
        });
      }
      // Titular da conta: obrigatório em toda opção com split e
      // destino da taxa Zailom. Sem owner active a conta não vende.
      let owner;
      try {
        const response = await request({ method: "GET", path: "/recipients/owner" });
        owner = response.data?.data ?? response.data;
      } catch {
        throw notReady();
      }
      if (!owner || typeof owner.id !== "string" || !owner.id.startsWith("rec_") ||
          owner.status !== "active")
        throw new ChargeError(
          "Pagamento online indisponível no momento. Tente novamente mais tarde.",
          503, "provider_owner_not_active");

      const { config, entries, adjustmentMinor } = buildSplitConfig({
        slices,
        owner: { recipientId: owner.id, amountMinor: input.splitMinor.zailom_fee },
        amountMinor: input.amountMinor,
      });
      const payload = buildTransactionPayload({ input, splitConfig: config, chargeId, paymentCustomer });
      let response;
      try {
        response = await request({
          method: "POST",
          path: "/transactions",
          body: payload,
          idempotencyKey: input.externalReference,
        });
      } catch (error) {
        if (error instanceof ChargeError) throw error;
        throw new ChargeError(
          "Não foi possível gerar o pagamento agora. Tente novamente em instantes.",
          error.status === 400 ? 422 : 502,
          error.code ?? "charge_provider_error");
      }
      const mapped = mapTransactionResponse(response.data);
      // Resposta só com cardId: busca o mascarado (GET por ID encontra
      // na hora). Falha aqui não desfaz a cobrança — volta o id.
      if (mapped.savedCard && !mapped.savedCard.last4 &&
          paymentCustomer?.provider_customer_id) {
        try {
          const found = await request({
            method: "GET",
            path: `/customers/${encodeURIComponent(paymentCustomer.provider_customer_id)}/cards/${encodeURIComponent(mapped.savedCard.id)}`,
          });
          mapped.savedCard = maskSavedCard(found.data?.data ?? found.data) ?? mapped.savedCard;
        } catch { /* saved_card com id já permite ao Booking listar depois */ }
      }
      return {
        ...mapped,
        splitEntries: entries,
        splitAdjustmentMinor: adjustmentMinor,
      };
    },
    /**
     * Estorno na Z2PAY (docs.z2pay.com/pt-BR/refunds):
     * - integral do que resta da transação sem devolução anterior:
     *   POST /transactions/:id/refund {reason} (estorna todos os
     *   pagamentos pagos pelo saldo restante);
     * - parcial (amountMinor menor que o total da cobrança, o que
     *   inclui retry do restante após devolução parcial):
     *   POST /payments/:paymentId/refund {amount (centavos), reason}
     *   — é a rota documentada de estorno parcial; amount nunca
     *   passa do que resta a estornar naquele pagamento.
     * Idempotency-Key estável da LINHA do estorno: repetir a mesma
     * linha nunca cria segundo estorno. Desfecho classificado
     * (refunds-core), nunca fingido:
     * - refunded só com soma por rfd_ cobrindo o valor pedido;
     * - failed só com prova terminal (todos os rfd_ failed/refused,
     *   ou transação terminal não-estornável) — e ainda assim o
     *   chamador retenta até 3x antes de declarar failed;
     * - ambíguo/transitório (rede, timeout, 5xx, 429, 400/404/422,
     *   409 sem prova terminal, lista vazia, failed+processing) é
     *   processing retryable com hold mantido; http/code/Retry-After
     *   vão no outcome p/ persistir e agendar sem martelar.
     */
    async refundCharge({ charge, reason, idempotencyKey, amountMinor: expectedMinor }) {
      // expectedMinor = valor DESTE estorno ainda não devolvido
      // (parcial da política ou restante após devolução parcial).
      const amountMinor = Number(expectedMinor ?? charge.amount_minor);
      const chargeTotalMinor = Number(charge.amount_minor);
      const partial = amountMinor < chargeTotalMinor;
      if (!charge.provider_charge_id)
        return {
          status: "failed", refunded: false, pending: false, simulated: false,
          retryable: false,
          providerRefundIds: [], providerStatus: null, refundedMinor: 0,
          providerHttpStatus: null,
          code: "refund_provider_charge_missing",
          message: "Esta cobrança não tem transação no provedor para estornar. Nada foi devolvido ao cliente.",
        };
      let paymentId = typeof charge.provider_payment_id === "string" &&
        charge.provider_payment_id.startsWith("pay_")
        ? charge.provider_payment_id : null;
      if (partial && !paymentId) {
        // Cobrança antiga sem pay_ gravado: busca o pagamento pago
        // da transação antes de desistir do parcial.
        try {
          const found = await request({
            method: "GET",
            path: `/transactions/${encodeURIComponent(charge.provider_charge_id)}`,
          });
          const txn = found.data?.data ?? found.data;
          const payments = Array.isArray(txn?.payments) ? txn.payments : [];
          const paid = payments.find((pay) =>
            typeof pay?.id === "string" && pay.id.startsWith("pay_") &&
            ["paid", "partially_refunded", "waiting_refund"]
              .includes(String(pay.status ?? "").toLowerCase()))
            ?? payments.find((pay) =>
              typeof pay?.id === "string" && pay.id.startsWith("pay_"));
          paymentId = paid?.id ?? null;
        } catch { /* sem prova do pagamento: processing abaixo */ }
        if (!paymentId)
          return {
            status: "processing", refunded: false, pending: true,
            simulated: false, retryable: true,
            providerRefundIds: [], providerStatus: null, refundedMinor: 0,
            providerHttpStatus: null,
            code: "refund_provider_payment_missing",
            message: "Ainda não foi possível identificar o pagamento desta cobrança no provedor para o estorno parcial. A parte em estorno segue retida e a tentativa será repetida automaticamente sem duplicar.",
          };
      }
      let response;
      try {
        response = await request({
          method: "POST",
          path: partial
            ? `/payments/${encodeURIComponent(paymentId)}/refund`
            : `/transactions/${encodeURIComponent(charge.provider_charge_id)}/refund`,
          body: partial
            ? { amount: amountMinor,
                reason: reason ?? "Cancelamento do agendamento pago online" }
            : { reason: reason ?? "Cancelamento do agendamento pago online" },
          idempotencyKey: idempotencyKey ?? `refund:${charge.id}`,
        });
      } catch (error) {
        const http = Number.isInteger(error.status) ? error.status : null;
        const base = {
          refunded: false, simulated: false, providerRefundIds: [],
          providerStatus: null, refundedMinor: 0, providerHttpStatus: http,
          providerErrorCode: typeof error.code === "string" ? error.code : null,
          retryAfterSeconds: error.retryAfterSeconds ?? null,
        };
        // 409 = nada estornável NESTE instante (já estornado, em
        // andamento ou ainda não liberado): reconcilia a transação
        // antes de qualquer conclusão — 409 sozinho não é falha.
        if (http === 409) {
          const state = await this.fetchChargeRefundState(
            charge.provider_charge_id, amountMinor).catch(() => null);
          if (state?.outcome) return { ...base, ...state.outcome,
            providerHttpStatus: http, providerErrorCode: base.providerErrorCode };
          return { ...base, status: "processing", pending: true, retryable: true,
            code: "refund_confirmation_pending",
            message: "O provedor ainda não confirmou o estorno desta cobrança. O saldo segue retido e a confirmação será repetida automaticamente sem duplicar." };
        }
        // 400/404/422/429/5xx/rede/config: transitório ou ambíguo.
        // Nada vira failed definitivo aqui; o worker retenta na
        // mesma linha/chave respeitando Retry-After/backoff.
        return { ...base, status: "processing", pending: true, retryable: true,
          code: http === 429 ? "refund_rate_limited" : "refund_confirmation_pending",
          message: "Ainda não foi possível confirmar o desfecho do estorno no provedor. O saldo segue retido e a confirmação será repetida automaticamente sem duplicar." };
      }
      const outcome = classifyProviderRefunds(
        extractProviderRefunds(response.data), amountMinor);
      return {
        ...outcome,
        refunded: outcome.status === "refunded",
        pending: outcome.status === "processing",
        simulated: false,
        providerHttpStatus: Number.isInteger(response.status) ? response.status : null,
        retryAfterSeconds: response.retryAfterSeconds ?? null,
      };
    },
    /** GET /refunds/:id — reconcilia estorno em processamento. */
    async fetchRefundStatus(providerRefundId, amountMinor) {
      const response = await request({
        method: "GET",
        path: `/refunds/${encodeURIComponent(providerRefundId)}`,
      });
      const refunds = extractProviderRefunds(response.data);
      const single = response.data?.data ?? response.data;
      const outcome = classifyProviderRefunds(
        refunds.length ? refunds : [single], amountMinor);
      return {
        ...outcome,
        refunded: outcome.status === "refunded",
        pending: outcome.status === "processing",
        simulated: false,
        providerHttpStatus: Number.isInteger(response.status) ? response.status : null,
        retryAfterSeconds: response.retryAfterSeconds ?? null,
      };
    },
    /**
     * Reconciliação antes de re-POST: GET /transactions/:id.
     * outcome != null só com prova (refunded integral, rfd_ em
     * andamento/terminal embutido, transação terminal). Sem prova
     * (paid sem rfd_ visível) outcome=null: nada criado é o caso
     * provável e re-POST com a MESMA chave da linha é seguro.
     */
    async fetchChargeRefundState(providerChargeId, amountMinor) {
      const response = await request({
        method: "GET",
        path: `/transactions/${encodeURIComponent(providerChargeId)}`,
      });
      const txn = response.data?.data ?? response.data;
      const txnStatus = typeof txn?.status === "string"
        ? txn.status.trim().toLowerCase() : null;
      const http = Number.isInteger(response.status) ? response.status : null;
      const embedded = extractProviderRefunds(response.data);
      if (embedded.length) {
        const outcome = classifyProviderRefunds(embedded, amountMinor);
        return { txnStatus, outcome: { ...outcome,
          refunded: outcome.status === "refunded",
          pending: outcome.status === "processing",
          simulated: false, providerHttpStatus: http } };
      }
      if (txnStatus === "refunded")
        return { txnStatus, outcome: {
          status: "refunded", refunded: true, pending: false, simulated: false,
          providerRefundIds: [], providerStatus: txnStatus,
          refundedMinor: amountMinor, code: null, providerHttpStatus: http,
          message: "Estorno concluído: o valor já havia sido devolvido ao cliente pelo provedor." } };
      if (txnStatus === "partially_refunded")
        // Parcial confirmado na transação, mas sem rfd_/valor nesta
        // leitura não dá para fechar a linha: processing sem
        // re-POST (repetir poderia devolver em dobro); quem fecha é
        // o webhook refund.refunded ou a consulta do rfd_.
        return { txnStatus, outcome: {
          status: "processing", refunded: false, pending: true, simulated: false,
          retryable: true, partial: true,
          providerRefundIds: [], providerStatus: txnStatus, refundedMinor: 0,
          code: "refund_partial_processing", providerHttpStatus: http,
          message: "Parte do valor já foi devolvida pelo provedor e a confirmação do estorno segue em andamento. A parte em estorno continua retida." } };
      if (["cancelled", "canceled", "failed", "expired", "charged_back", "chargeback"]
          .includes(txnStatus))
        return { txnStatus, outcome: {
          status: "failed", refunded: false, pending: false, simulated: false,
          retryable: false,
          providerRefundIds: [], providerStatus: txnStatus, refundedMinor: 0,
          code: "refund_not_refundable", providerHttpStatus: http,
          message: "O provedor informou que não há pagamento estornável nesta cobrança. Nada foi devolvido ao cliente." } };
      return { txnStatus, outcome: null };
    },
    /** Consulta p/ polling/reconciliação: GET /transactions/:id. */
    async fetchChargeStatus(providerChargeId) {
      const response = await request({
        method: "GET",
        path: `/transactions/${encodeURIComponent(providerChargeId)}`,
      });
      const txn = response.data?.data ?? response.data;
      return typeof txn?.status === "string" ? txn.status : null;
    },
  };
}

export function getChargeProvider(env = process.env, deps = {}) {
  const mode = (env.ZAILOM_PAY_CHARGE_PROVIDER ?? "sandbox").trim().toLowerCase();
  if (mode === "sandbox") return sandboxProvider();
  if (mode === "z2pay") return z2payProvider(env, deps);
  throw notReady();
}
