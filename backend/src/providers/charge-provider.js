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
    async refundCharge({ charge }) {
      return {
        status: "refunded", refunded: true, pending: false, simulated: true,
        providerRefundIds: [], providerStatus: "refunded",
        refundedMinor: Number(charge.amount_minor ?? 0), code: null,
        message: "Estorno concluído no sandbox (simulado, sem dinheiro real).",
      };
    },
    async fetchRefundStatus() {
      return {
        status: "refunded", refunded: true, pending: false, simulated: true,
        providerRefundIds: [], providerStatus: "refunded",
        refundedMinor: null, code: null, message: null,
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
     * POST /transactions/:id/refund {reason} (obrigatório na Z2PAY),
     * Idempotency-Key estável por tentativa gravada no Pay: repetir a
     * mesma tentativa nunca cria segundo estorno. Devolve o desfecho
     * classificado (refunds-core) em vez de fingir: refunded só com a
     * soma devolvida cobrindo a cobrança; failed/refused é falha
     * definitiva; pending/processing/awaiting_bank_details segue em
     * andamento (webhook refund.* ou consulta reconcilia); erro de
     * rede/5xx é desfecho desconhecido = processing retido.
     */
    async refundCharge({ charge, reason, idempotencyKey, amountMinor: expectedMinor }) {
      // expectedMinor = restante a devolver (retry após devolução
      // parcial): o provedor só estorna o que falta da transação.
      const amountMinor = Number(expectedMinor ?? charge.amount_minor);
      if (!charge.provider_charge_id)
        return {
          status: "failed", refunded: false, pending: false, simulated: false,
          providerRefundIds: [], providerStatus: null, refundedMinor: 0,
          code: "refund_provider_charge_missing",
          message: "Esta cobrança não tem transação no provedor para estornar. Nada foi devolvido ao cliente.",
        };
      let response;
      try {
        response = await request({
          method: "POST",
          path: `/transactions/${encodeURIComponent(charge.provider_charge_id)}/refund`,
          body: { reason: reason ?? "Cancelamento do agendamento pago online" },
          idempotencyKey: idempotencyKey ?? `refund:${charge.id}`,
        });
      } catch (error) {
        // 409 = nada estornável (nada pago ou tudo já estornado):
        // reconcilia pelo status da transação antes de declarar falha.
        if (error.status === 409) {
          const txnStatus = await request({
            method: "GET",
            path: `/transactions/${encodeURIComponent(charge.provider_charge_id)}`,
          }).then((r) => {
            const txn = r.data?.data ?? r.data;
            return typeof txn?.status === "string" ? txn.status : null;
          }).catch(() => null);
          if (txnStatus === "refunded")
            return {
              status: "refunded", refunded: true, pending: false, simulated: false,
              providerRefundIds: [], providerStatus: txnStatus,
              refundedMinor: amountMinor, code: null,
              message: "Estorno concluído: o valor já havia sido devolvido ao cliente pelo provedor.",
            };
          return {
            status: "failed", refunded: false, pending: false, simulated: false,
            providerRefundIds: [], providerStatus: txnStatus, refundedMinor: 0,
            code: "refund_not_refundable",
            message: "O provedor informou que não há pagamento estornável nesta cobrança. Nada foi devolvido ao cliente.",
          };
        }
        if ([400, 404, 422].includes(error.status) ||
            ["Z2PAY_DISABLED", "Z2PAY_NOT_CONFIGURED"].includes(error.code))
          return {
            status: "failed", refunded: false, pending: false, simulated: false,
            providerRefundIds: [], providerStatus: null, refundedMinor: 0,
            code: error.code ?? "refund_refused",
            message: "Não foi possível estornar agora: o provedor recusou o pedido. Nada foi devolvido ao cliente; tente novamente com uma nova chave de idempotência.",
          };
        // Rede/timeout/5xx: o estorno pode ter sido criado. Não finge
        // falha nem sucesso — processing, saldo retido, e repetir com
        // a mesma chave reconcilia sem duplicar.
        return {
          status: "processing", refunded: false, pending: true, simulated: false,
          providerRefundIds: [], providerStatus: null, refundedMinor: 0,
          code: "refund_confirmation_pending",
          message: "Ainda não foi possível confirmar o desfecho do estorno no provedor. O saldo segue retido; repita com a mesma chave de idempotência para reconciliar sem duplicar.",
        };
      }
      const outcome = classifyProviderRefunds(
        extractProviderRefunds(response.data), amountMinor);
      return {
        ...outcome,
        refunded: outcome.status === "refunded",
        pending: outcome.status === "processing",
        simulated: false,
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
      };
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
