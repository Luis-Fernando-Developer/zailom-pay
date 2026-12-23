// Zailom Pay — provedor de cobrança atrás de uma interface única.
//
// Modos (env ZAILOM_PAY_CHARGE_PROVIDER):
// - "sandbox" (padrão): determinístico, sem dinheiro real. Só aceita chave
//   de produto de ambiente sandbox (zpk_test_...); chave live é recusada
//   para nunca "confirmar" pagamento fictício em produção.
// - "z2pay": gateway real. AINDA NÃO LIGADO: falta mapear o contrato
//   oficial da Z2PAY de criação de cobrança com split + repasse PIX
//   (endpoint/payload/resposta/webhook) no Sandbox da conta. O ponto exato
//   de ligação é createCharge/refundCharge abaixo, usando z2payRequest()
//   de ./z2pay.js com idempotencyKey = external_reference. Enquanto isso,
//   o modo z2pay recusa com erro claro e NENHUMA cobrança é criada —
//   nunca reter dinheiro nem confirmar sem o provedor.
import { createHash } from "node:crypto";
import { ChargeError, fromMinor } from "../charges-core.js";

const sha = (v) => createHash("sha256").update(v).digest("hex");

function sandboxProvider() {
  return {
    code: "sandbox",
    simulated: true,
    assertUsable(product) {
      if (product.environment === "production")
        throw new ChargeError(
          "Pagamento online indisponível no momento. Tente novamente mais tarde.",
          503, "charge_provider_not_ready");
    },
    async createCharge({ chargeId, input, checkoutToken, apiPublicUrl }) {
      const base = (apiPublicUrl ?? "").replace(/\/$/, "");
      const checkoutUrl = `${base}/v1/charges/${chargeId}/checkout?token=${checkoutToken}`;
      const digest = sha(input.externalReference).slice(0, 32);
      return {
        providerChargeId: `sbx_${digest}`,
        checkoutUrl,
        // Copia-e-cola fictício e determinístico, marcado como sandbox.
        pixPayload: input.method === "PIX"
          ? `SANDBOX-PIX-${digest}-${fromMinor(input.amountMinor).toFixed(2)}` : null,
        pixQrCode: null,
        bankSlipUrl: input.method === "BOLETO" ? checkoutUrl : null,
      };
    },
    async refundCharge() {
      return { refunded: true, simulated: true };
    },
  };
}

function z2payProvider() {
  const notReady = () => {
    throw new ChargeError(
      "Pagamento online indisponível no momento. Tente novamente mais tarde.",
      503, "charge_provider_not_ready");
  };
  return {
    code: "z2pay",
    simulated: false,
    assertUsable() {
      // TODO(ligação real): só liberar quando createCharge/refundCharge
      // estiverem mapeados e homologados no Sandbox da Z2PAY
      // (docs/booking-contrato.md, seção "Ligação do gateway real").
      notReady();
    },
    async createCharge() { notReady(); },
    async refundCharge() { notReady(); },
  };
}

export function getChargeProvider(env = process.env) {
  const mode = (env.ZAILOM_PAY_CHARGE_PROVIDER ?? "sandbox").trim().toLowerCase();
  if (mode === "sandbox") return sandboxProvider();
  if (mode === "z2pay") return z2payProvider();
  throw new ChargeError(
    "Pagamento online indisponível no momento. Tente novamente mais tarde.",
    503, "charge_provider_not_ready");
}
