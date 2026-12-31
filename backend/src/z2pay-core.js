// Zailom Pay — núcleo puro da ligação com a Z2PAY (docs.z2pay.com).
// Sem banco, sem rede: mapeamentos e regras testáveis de forma
// determinística. Valores sempre em centavos inteiros, como na Z2PAY.
//
// Fatos da documentação oficial usados aqui:
// - Recebedor só é destino válido de split com status "active"
//   (evento recipient.approved); estados: new, pending,
//   awaiting_liveness, active, refused.
// - Split vai em payments[].split (inline) ao criar a transação
//   (POST /transactions); exatamente um item liable, pelo menos um
//   processingFee, recebedor titular (owner, GET /recipients/owner)
//   em toda opção com split; valueType "fixed" = centavos e a soma
//   dos itens é o valor do pagamento.
// - referenceCode/additionalInfo são campos de entrada da transação e
//   voltam nos webhooks transaction.* (envelope {id,type,data,...}).
// - Saque: POST /withdrawals {recipientId, amount, currency:"BRL"}
//   para a conta bancária validada do recebedor (titularidade
//   confirmada); não há saque para chave PIX avulsa na documentação.
//   Saldo sacável: GET /wallets/owner/:ownerId/balance.
// - Estorno: POST /transactions/:id/refund {reason} (obrigatório),
//   Idempotency-Key suportado; resposta {refunds, processResults};
//   reembolso (rfd_) tem ciclo próprio (pending/approved/processing/
//   refunded/refused/failed/awaiting_bank_details/...) com eventos
//   refund.* e consulta GET /refunds/:id.
import { ChargeError } from "./charges-core.js";
import { maskSavedCard } from "./saved-cards-core.js";

/**
 * Status do vínculo Z2PAY -> kyc_status interno (zp_kyc_status).
 * Só o vocabulário oficial da Z2PAY conta: "active" é o único estado
 * aprovado. Sinônimos genéricos ("approved", "verified", "completed")
 * de outro provedor/manual/sandbox simulado NUNCA aprovam um recebedor
 * real — devolvem null (sem mudança) em vez de "approved".
 */
export function mapRecipientStatus(value) {
  const s = String(value ?? "").trim().toLowerCase();
  if (s === "active") return "approved";
  if (s === "refused") return "rejected";
  if (s === "awaiting_liveness") return "action_required";
  if (["pending", "new"].includes(s)) return "pending";
  return null;
}

export const KYC_PROOF_SOURCES = new Set(["z2pay_webhook", "z2pay_sync"]);

/**
 * Prova de KYC: aprovado só quando webhook assinado ou sincronização
 * (GET /recipients/:id) da Z2PAY provou status "active" — com fonte,
 * data e ambiente registrados. Aprovação manual, de painel, de
 * provedor genérico ou simulada em sandbox não tem prova e não vale
 * para dinheiro real; prova de sandbox só vale em produto sandbox
 * (e vice-versa).
 */
export function isRecipientKycApproved(recipient, productEnvironment = null) {
  if (!recipient?.externalRecipientId) return false;
  if (recipient.providerStatus !== "active") return false;
  if (recipient.kycStatus !== "approved") return false;
  if (!KYC_PROOF_SOURCES.has(recipient.kycVerificationSource)) return false;
  if (!recipient.kycVerifiedAt) return false;
  if (!["sandbox", "production"].includes(recipient.kycEnvironment)) return false;
  if (productEnvironment && recipient.kycEnvironment !== productEnvironment)
    return false;
  return true;
}

/**
 * Visão explícita da prova para quem consome a API: aprovação sandbox
 * (automática, sem documento) é aprovação DE TESTE, válida só no
 * sandbox e rotulada como tal — nunca "simulação" nem aprovação de
 * produção. Sem prova neste ambiente, kycLinkRequired manda gerar o
 * link real de verificação (documento) em vez de dizer "já aprovado".
 */
export function kycApprovalView(recipient, productEnvironment = null) {
  const kycApproved = isRecipientKycApproved(recipient, productEnvironment);
  const environment = productEnvironment ?? recipient?.kycEnvironment ?? null;
  return {
    kycApproved,
    kycProof: kycApproved,
    kycEnvironment: recipient?.kycEnvironment ?? null,
    environment,
    testApproval: kycApproved && environment === "sandbox",
    simulation: false,
    kycLinkRequired: Boolean(recipient?.externalRecipientId && !kycApproved),
  };
}

/**
 * A resposta da Z2PAY prova aprovação? Exige status active, rodada de
 * análise encerrada (analysisComplete !== false) e nenhuma pendência
 * bloqueante aberta. Sem isso é só "em análise", nunca aprovado.
 */
export function recipientApprovalProven(data) {
  if (!data || typeof data !== "object") return false;
  if (String(data.status ?? "").trim().toLowerCase() !== "active") return false;
  if (data.analysisComplete === false) return false;
  const pendencies = Array.isArray(data.pendencies) ? data.pendencies : [];
  if (pendencies.some((item) =>
    item?.severity === "blocking" && item?.status !== "resolved")) return false;
  const blocking = data.pendenciesSummary?.blocking;
  if (Number.isInteger(blocking) && blocking > 0) return false;
  return true;
}

/** Sem KYC aprovado com prova Z2PAY não é destino de split nem saca. */
export function assertRecipientApproved(recipient, beneficiaryType, productEnvironment = null) {
  const label = beneficiaryType === "autonomous" ? "O profissional" : "A empresa";
  if (!recipient?.externalRecipientId)
    throw new ChargeError(
      `${label} ainda não concluiu o cadastro de recebedor. Pagamento online indisponível no momento.`,
      422, "recipient_not_onboarded");
  if (!isRecipientKycApproved(recipient, productEnvironment))
    throw new ChargeError(
      `${label} ainda não teve o cadastro aprovado (KYC) para receber pagamentos. Pagamento online indisponível no momento.`,
      422, "recipient_kyc_not_approved");
}

/**
 * Ambiente do produto x ambiente Z2PAY. Sandbox só com chave test e
 * base sandbox; produção só com Z2PAY_ENVIRONMENT=production, provider
 * z2pay e base de produção. Nunca primeiro teste com dinheiro real.
 */
export function z2payEnvironmentDecision(productEnvironment, env = {}) {
  const z2payEnv = (env.Z2PAY_ENVIRONMENT ?? "sandbox").trim().toLowerCase();
  const provider = (env.ZAILOM_PAY_CHARGE_PROVIDER ?? "sandbox").trim().toLowerCase();
  let host = null;
  try { host = new URL(env.Z2PAY_API_BASE_URL ?? "").hostname; } catch { host = null; }
  if (env.Z2PAY_ENABLED !== "true" || !env.Z2PAY_API_KEY || !host)
    return { ok: false, code: "charge_provider_not_ready" };
  if (productEnvironment === "sandbox")
    return z2payEnv === "sandbox" && host === "api.sandbox.z2pay.com"
      ? { ok: true, environment: "sandbox" }
      : { ok: false, code: "charge_provider_not_ready" };
  if (productEnvironment === "production")
    return z2payEnv === "production" && provider === "z2pay" && host === "api.z2pay.com"
      ? { ok: true, environment: "production" }
      : { ok: false, code: "charge_provider_not_ready" };
  return { ok: false, code: "charge_provider_not_ready" };
}

/**
 * Ambiente que uma prova Z2PAY pode carimbar: só quando o ambiente
 * declarado e o host da API combinam (sandbox x produção). Mistura
 * não prova nada — devolve null e o KYC não aprova.
 */
export function z2payProofEnvironment(env = {}) {
  const z2payEnv = (env.Z2PAY_ENVIRONMENT ?? "").trim().toLowerCase();
  let host = null;
  try { host = new URL(env.Z2PAY_API_BASE_URL ?? "").hostname; } catch { host = null; }
  if (z2payEnv === "sandbox" && host === "api.sandbox.z2pay.com") return "sandbox";
  if (z2payEnv === "production" && host === "api.z2pay.com") return "production";
  return null;
}

/** Onboarding de recebedor segue a mesma trava de ambiente. */
export function recipientEnvironmentAllowed(productEnvironment, env = {}) {
  const z2payEnv = (env.Z2PAY_ENVIRONMENT ?? "sandbox").trim().toLowerCase();
  const provider = (env.ZAILOM_PAY_CHARGE_PROVIDER ?? "sandbox").trim().toLowerCase();
  if (productEnvironment === "sandbox") return z2payEnv === "sandbox";
  if (productEnvironment === "production")
    return z2payEnv === "production" && provider === "z2pay";
  return false;
}

/**
 * Monta o split inline (fixed, centavos) da transação.
 * slices: [{beneficiaryType, recipientId, amountMinor}] com parte > 0
 * (empresa/autônomo) e owner: {recipientId, amountMinor} (taxa Zailom).
 * O titular entra sempre: com taxa zero, recebe 1 centavo tirado da
 * maior fatia (ajuste devolvido em adjustmentMinor para auditoria).
 * Fatias do mesmo recebedor são somadas. processingFee em todas as
 * fatias (taxa da Z2PAY dividida proporcionalmente); liable é a
 * empresa, senão o autônomo, senão o titular.
 */
export function buildSplitConfig({ slices, owner, amountMinor }) {
  const entries = slices
    .filter((s) => s.amountMinor > 0)
    .map((s) => ({ ...s }));
  let adjustmentMinor = 0;
  const ownerAlreadyIn = entries.some((e) => e.recipientId === owner.recipientId);
  let ownerAmount = owner.amountMinor;
  if (ownerAmount <= 0 && !ownerAlreadyIn) {
    if (!entries.length || amountMinor < 2)
      throw new ChargeError(
        "Valor da cobrança insuficiente para a divisão de valores.",
        422, "split_amount_too_small");
    const largest = entries.reduce((a, b) => (b.amountMinor > a.amountMinor ? b : a));
    largest.amountMinor -= 1;
    ownerAmount = 1;
    adjustmentMinor = 1;
  }
  if (ownerAmount > 0)
    entries.push({ beneficiaryType: "zailom_fee", recipientId: owner.recipientId, amountMinor: ownerAmount });

  const liableType = entries.some((e) => e.beneficiaryType === "company" && e.amountMinor > 0)
    ? "company"
    : entries.some((e) => e.beneficiaryType === "autonomous" && e.amountMinor > 0)
      ? "autonomous" : "zailom_fee";
  const liableRecipientId = entries.find((e) => e.beneficiaryType === liableType)?.recipientId;

  const byRecipient = new Map();
  for (const entry of entries) {
    if (entry.amountMinor <= 0) continue;
    const current = byRecipient.get(entry.recipientId) ?? 0;
    byRecipient.set(entry.recipientId, current + entry.amountMinor);
  }
  const config = [...byRecipient.entries()].map(([recipientId, value]) => ({
    recipientId,
    value,
    valueType: "fixed",
    type: "sale",
    processingFee: true,
    liable: recipientId === liableRecipientId,
  }));
  const total = config.reduce((sum, item) => sum + item.value, 0);
  if (total !== amountMinor || config.filter((i) => i.liable).length !== 1)
    throw new ChargeError("A divisão de valores não fecha com o total da cobrança.", 400, "split_mismatch");
  return { config, entries, adjustmentMinor };
}

const PAYMENT_METHODS = { PIX: "pix", BOLETO: "boleto", CREDIT_CARD: "credit_card" };

/**
 * Corpo de POST /transactions. Cartão: payments[].creditCard.token
 * (tok_ do Tokenizer, uso único) ou .id (crd_ salvo). Salvar é
 * customerId + token (a Z2PAY materializa o crd_ sem flag); token
 * sem customerId cobra uma vez e não salva nada. PIX/boleto dispensam
 * o objeto do meio (defaults da Z2PAY: Pix 30 min, boleto 3 dias).
 * paymentCustomer = mapping validado por charges.js/payment-methods.js.
 */
export function buildTransactionPayload({ input, splitConfig, chargeId, paymentCustomer = null }) {
  const paymentMethod = PAYMENT_METHODS[input.method];
  if (!paymentMethod)
    throw new ChargeError(
      "Pagamento com cartão indisponível no momento. Use PIX ou boleto.",
      422, "method_not_supported_by_provider");
  const card = input.card ?? null;
  if (input.method === "CREDIT_CARD" && !card)
    throw new ChargeError(
      "Para pagar com cartão, informe um cartão novo ou um cartão salvo.",
      422, "card_required");
  if (card?.card_id && !paymentCustomer?.provider_customer_id)
    throw new ChargeError(
      "Cartão salvo não encontrado para este cliente.", 404, "saved_card_not_found");
  if (card?.save && !paymentCustomer?.provider_customer_id)
    throw new ChargeError(
      "Para salvar o cartão, informe nome, e-mail e CPF/CNPJ do cliente.",
      422, "payer_incomplete_for_saved_card");
  const document = input.payer.cpf_cnpj ?? "";
  if (!input.payer.name || !input.payer.email || ![11, 14].includes(document.length))
    throw new ChargeError(
      "Para gerar o pagamento, informe nome, e-mail e CPF/CNPJ do cliente.",
      422, "payer_incomplete_for_provider");
  const payment = {
    paymentMethod,
    amount: input.amountMinor,
    split: splitConfig,
  };
  if (card) payment.creditCard = card.card_id ? { id: card.card_id } : { token: card.token };
  const payload = {
    referenceCode: input.externalReference,
    additionalInfo: {
      zailomChargeId: chargeId,
      externalReference: input.externalReference,
      product: "booking",
    },
    items: [{
      description: input.description ?? "Agendamento online",
      quantity: 1,
      amount: input.amountMinor,
    }],
    payments: [payment],
  };
  if (paymentCustomer?.provider_customer_id && (card?.card_id || card?.save)) {
    // Cadastro reutilizável: é o customerId que liga o crd_ ao cliente.
    payload.customerId = paymentCustomer.provider_customer_id;
  } else {
    const customer = {
      name: input.payer.name,
      email: input.payer.email,
      document,
      documentType: document.length === 11 ? "cpf" : "cnpj",
      type: document.length === 11 ? "individual" : "company",
    };
    if (input.payer.phone) customer.phone = input.payer.phone;
    payload.customer = customer;
  }
  return payload;
}

/** Resposta da transação -> forma interna do provider. */
export function mapTransactionResponse(data) {
  const txn = data?.data ?? data;
  if (!txn || typeof txn.id !== "string" || !txn.id.startsWith("txn_"))
    throw new ChargeError(
      "Pagamento online indisponível no momento. Tente novamente mais tarde.",
      502, "charge_provider_invalid_response");
  const payment = Array.isArray(txn.payments) ? txn.payments[0] ?? {} : {};
  return {
    providerChargeId: txn.id,
    providerPaymentId: typeof payment.id === "string" ? payment.id : null,
    providerStatus: typeof txn.status === "string" ? txn.status : null,
    checkoutUrl: payment.boletoUrl ?? null,
    pixPayload: payment.pixCopyPaste ?? null,
    pixQrCode: payment.pixUrl ?? null,
    bankSlipUrl: payment.boletoUrl ?? null,
    // crd_ materializado/usado, já mascarado (nunca token/PAN/CVV).
    savedCard: maskSavedCard(
      payment.card ?? (payment.cardId ? { id: payment.cardId } : null)),
  };
}

/**
 * Evento Z2PAY -> ação interna.
 * {kind:"charge", providerChargeId, toStatus} |
 * {kind:"recipient", externalRecipientId, kycStatus?, contractSignatureRequired?} |
 * {kind:"withdrawal", providerWithdrawalId, toStatus} | {kind:"ignore"}
 */
export function mapZ2PayWebhookEvent(event) {
  const type = typeof event?.type === "string" ? event.type : "";
  const data = event?.data && typeof event.data === "object" ? event.data : {};
  // Ciclo próprio do reembolso: refund.* finaliza/retém o registro
  // de estorno sem fingir — failed/refused libera a parte retida
  // após os retries, refunded confirma a parte do rfd_ (parcial
  // mantém a cobrança paga com o retido; só o acumulado cobrindo
  // o total estorna a cobrança).
  const refundStatus = {
    "refund.created": "processing",
    "refund.approved": "processing",
    "refund.processing": "processing",
    "refund.awaiting_bank_details": "processing",
    "refund.bank_details_received": "processing",
    "refund.invalid_bank_details": "processing",
    "refund.ted_processing": "processing",
    "refund.refunded": "refunded",
    "refund.failed": "failed",
    "refund.refused": "failed",
  }[type];
  if (refundStatus) {
    const providerChargeId = data.transactionId;
    if (typeof providerChargeId !== "string" || !providerChargeId.startsWith("txn_"))
      return { kind: "ignore", reason: "sem transactionId" };
    return {
      kind: "refund",
      providerChargeId,
      refundStatus,
      providerRefundId: typeof data.id === "string" && data.id.startsWith("rfd_")
        ? data.id : null,
      providerStatus: typeof data.status === "string" ? data.status : type,
      amountMinor: Number.isInteger(data.amount) ? data.amount : null,
    };
  }
  const chargeStatus = {
    "transaction.paid": "paid",
    "transaction.refunded": "refunded",
    "transaction.chargeback": "charged_back",
    "transaction.canceled": "cancelled",
    "transaction.refused": "failed",
    "transaction.failed": "failed",
    "payment.paid": "paid",
    "payment.refunded": "refunded",
    "payment.chargeback": "charged_back",
    "chargeback.lost": "charged_back",
  }[type];
  if (chargeStatus) {
    const providerChargeId = type.startsWith("transaction.")
      ? data.id : data.transactionId;
    if (typeof providerChargeId !== "string" || !providerChargeId.startsWith("txn_"))
      return { kind: "ignore", reason: "sem transactionId" };
    return {
      kind: "charge",
      providerChargeId,
      toStatus: chargeStatus,
      amountMinor: Number.isInteger(data.amount) ? data.amount : null,
    };
  }
  if (type.startsWith("recipient.")) {
    const externalRecipientId = data.id ?? data.recipientId;
    if (typeof externalRecipientId !== "string" || !externalRecipientId.startsWith("rec_"))
      return { kind: "ignore", reason: "sem recipientId" };
    if (type === "recipient.contract_signed")
      return { kind: "recipient", externalRecipientId, contractSignatureRequired: false };
    if (type === "recipient.contract_requested")
      return { kind: "recipient", externalRecipientId, contractSignatureRequired: true };
    if (type === "recipient.approved") {
      // Só aprova se o payload prova active/documentação encerrada;
      // evento aprovado com status divergente ou análise aberta não
      // vira KYC aprovado (fica em análise até o sync provar).
      const proven = recipientApprovalProven(
        data.status === undefined ? { ...data, status: "active" } : data);
      return proven
        ? { kind: "recipient", externalRecipientId, providerStatus: "active",
            kycStatus: "approved", kycProof: true }
        : { kind: "recipient", externalRecipientId,
            providerStatus: typeof data.status === "string" ? data.status : "pending",
            kycStatus: "under_review", kycProof: false };
    }
    if (type === "recipient.refused")
      return { kind: "recipient", externalRecipientId, providerStatus: "refused", kycStatus: "rejected", kycProof: false };
    const providerStatus = typeof data.status === "string" ? data.status : null;
    const proven = recipientApprovalProven(data);
    return {
      kind: "recipient",
      externalRecipientId,
      providerStatus,
      kycStatus: providerStatus === "active" && !proven
        ? "under_review" : mapRecipientStatus(providerStatus),
      kycProof: proven,
      contractSignatureRequired:
        typeof data.contract?.signatureRequired === "boolean"
          ? data.contract.signatureRequired : undefined,
    };
  }
  if (type.startsWith("withdrawal.")) {
    const toStatus = {
      "withdrawal.requested": "requested",
      "withdrawal.paid": "paid",
      "withdrawal.rejected": "failed",
      "withdrawal.failed": "failed",
    }[type];
    if (!toStatus || typeof data.id !== "string" || !data.id.startsWith("wdr_"))
      return { kind: "ignore", reason: "saque sem mapeamento" };
    return { kind: "withdrawal", providerWithdrawalId: data.id, toStatus };
  }
  return { kind: "ignore", reason: "evento sem ação interna" };
}

/**
 * Saldo da carteira do recebedor (empresa/autônomo): divisões pagas
 * menos saques vivos (requested/approved/processing/paid), menos
 * reservas ativas informadas pelo Booking (ex.: salário de fixo, que
 * não tem carteira) e menos reservas de salário já consumidas.
 * Saque da empresa só sai do disponível não reservado. Estorno
 * reverte a divisão (sai do crédito) e pode deixar o saldo negativo.
 */
export function computeRecipientBalance({
  paidSplitMinor = 0, pendingSplitMinor = 0, refundPendingSplitMinor = 0,
  withdrawals = [], reserves = [],
}) {
  const live = new Set(["requested", "approved", "processing", "paid"]);
  const withdrawnMinor = withdrawals
    .filter((w) => live.has(w.status))
    .reduce((sum, w) => sum + Number(w.amountMinor ?? w.amount_minor ?? 0), 0);
  const amountOf = (r) => Number(r.amountMinor ?? r.amount_minor ?? 0);
  const reservedMinor = reserves
    .filter((r) => r.status === "active")
    .reduce((sum, r) => sum + amountOf(r), 0);
  const consumedReserveMinor = reserves
    .filter((r) => r.status === "consumed")
    .reduce((sum, r) => sum + amountOf(r), 0);
  const paidMinor = Number(paidSplitMinor);
  const grossAvailableMinor = paidMinor - withdrawnMinor - consumedReserveMinor;
  return {
    paidSplitMinor: paidMinor,
    pendingSplitMinor: Number(pendingSplitMinor),
    // Retido por estorno em processamento: fora do disponível (não
    // entra em paidSplitMinor) e visível para a carteira explicar.
    refundPendingSplitMinor: Number(refundPendingSplitMinor),
    withdrawnMinor,
    reservedMinor,
    consumedReserveMinor,
    grossAvailableMinor,
    availableMinor: grossAvailableMinor - reservedMinor,
  };
}

/** Reserva (ex.: salário) só sobre saldo disponível não reservado. */
export function assertReserveAllowed({ kycApproved, amountMinor, availableMinor }) {
  if (kycApproved !== true)
    throw new ChargeError(
      "Cadastro ainda não aprovado (KYC): a carteira só opera depois da aprovação.",
      422, "recipient_kyc_not_approved");
  if (!Number.isInteger(amountMinor) || amountMinor <= 0)
    throw new ChargeError("Valor da reserva inválido.", 400, "invalid_amount");
  if (amountMinor > availableMinor)
    throw new ChargeError(
      "Saldo disponível insuficiente para esta reserva (o já reservado não entra).",
      422, "insufficient_balance");
}

/**
 * Execução do salário do fixo (sem carteira) via PIX da carteira da
 * empresa: a documentação Z2PAY lida não cobre transferência PIX a
 * terceiro — saque (POST /withdrawals) só vai para a conta bancária
 * validada do próprio recebedor. Sem inventar endpoint: no provider
 * z2pay a execução recusa e a reserva fica ativa; no sandbox
 * simulado marca pago fictício p/ testar o fluxo sem dinheiro real.
 */
export function salaryExecutionDecision(providerMode, productEnvironment) {
  if (providerMode === "sandbox" && productEnvironment === "sandbox")
    return { ok: true, simulated: true };
  return {
    ok: false,
    code: "salary_transfer_not_available",
    message: "Pagamento de salário via PIX ainda não está disponível: o provedor não oferece transferência a terceiro neste contrato. O valor segue reservado na carteira da empresa.",
  };
}

export function normalizePixKey(type, key) {
  if (typeof key !== "string" || !key.trim()) return null;
  const value = key.trim();
  const t = typeof type === "string" ? type.trim().toLowerCase() : "";
  if (["cpf", "cnpj", "phone"].includes(t)) return value.replace(/\D/g, "");
  if (t === "email") return value.toLowerCase();
  return value;
}

export function pixKeyTypeOf(key) {
  if (typeof key !== "string" || !key.trim()) return null;
  const value = key.trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return "email";
  const digits = value.replace(/\D/g, "");
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return "random";
  if (digits.length === 11 && /^[\d.\-\s]+$/.test(value)) return "cpf";
  if (digits.length === 14 && /^[\d.\-/\s]+$/.test(value)) return "cnpj";
  if (digits.length >= 10 && digits.length <= 13) return "phone";
  return "random";
}

/**
 * Travas do pedido de saque (puras): KYC aprovado, saldo, chave PIX
 * do mesmo titular. registeredPixKey é a chave cadastrada no
 * recebedor; sem cadastro, só chave CPF/CNPJ igual ao documento do
 * titular passa (e-mail/telefone/aleatória não provam titularidade).
 */
export function assertWithdrawalAllowed({
  kycApproved, amountMinor, availableMinor, pixKey, pixKeyType,
  registeredPixKey, registeredPixKeyType, holderDocument,
}) {
  if (kycApproved !== true)
    throw new ChargeError(
      "Cadastro ainda não aprovado (KYC): o saque só é liberado depois da aprovação.",
      422, "recipient_kyc_not_approved");
  if (!Number.isInteger(amountMinor) || amountMinor <= 0)
    throw new ChargeError("Valor do saque inválido.", 400, "invalid_amount");
  if (amountMinor > availableMinor)
    throw new ChargeError("Saldo insuficiente para este saque.", 422, "insufficient_balance");
  const type = pixKeyType ?? pixKeyTypeOf(pixKey);
  const normalized = normalizePixKey(type, pixKey);
  if (!normalized)
    throw new ChargeError("Informe a chave PIX de recebimento.", 400, "pix_key_missing");
  if (registeredPixKey) {
    const registered = normalizePixKey(registeredPixKeyType ?? type, registeredPixKey);
    if (normalized !== registered)
      throw new ChargeError(
        "A chave PIX informada não é a cadastrada para este recebedor. O saque só sai para a chave do mesmo titular.",
        422, "pix_key_mismatch");
  } else if (["cpf", "cnpj"].includes(type)) {
    if (normalized !== String(holderDocument ?? "").replace(/\D/g, ""))
      throw new ChargeError(
        "A chave PIX informada não pertence ao titular do cadastro.",
        422, "pix_key_mismatch");
  } else {
    throw new ChargeError(
      "Cadastre a chave PIX do recebedor antes de sacar (a chave precisa ser do mesmo titular).",
      422, "pix_key_not_registered");
  }
  return { pixKeyType: type, pixKey: normalized };
}

/**
 * Normaliza a chave PIX do cadastro pelo documento do titular.
 * Chave CPF/CNPJ tem o tipo derivado dos dígitos (seleção errada na
 * tela não pode mandar CPF como CNPJ) e precisa ser o próprio
 * documento: saque é só para o mesmo titular.
 */
export function normalizeRecipientPixKey({ document, pixKey, pixKeyType }) {
  if (typeof pixKey !== "string" || !pixKey.trim()) return { pixKey: null, pixKeyType: null };
  const holder = String(document ?? "").replace(/\D/g, "");
  const raw = pixKey.trim();
  const digitsOnly = raw.replace(/\D/g, "");
  const selected = typeof pixKeyType === "string" ? pixKeyType.trim().toLowerCase() : "";
  const looksDocument = [11, 14].includes(digitsOnly.length) && /^[\d.\-/ ]+$/.test(raw);
  if (looksDocument || ["cpf", "cnpj"].includes(selected)) {
    if (![11, 14].includes(digitsOnly.length))
      throw new ChargeError(
        "Chave PIX CPF/CNPJ inválida: informe 11 dígitos (CPF) ou 14 dígitos (CNPJ).",
        400, "pix_key_invalid");
    if (digitsOnly !== holder)
      throw new ChargeError(
        "A chave PIX CPF/CNPJ precisa ser o documento do titular cadastrado.",
        422, "pix_key_mismatch");
    return { pixKey: digitsOnly, pixKeyType: digitsOnly.length === 11 ? "cpf" : "cnpj" };
  }
  const type = selected || pixKeyTypeOf(raw);
  return { pixKey: normalizePixKey(type, raw), pixKeyType: type };
}

/**
 * Campos do recebedor travados depois do envio à Z2PAY/aprovação.
 * Compara valores normalizados (só nomes de campo voltam — nenhum
 * dado pessoal entra em erro/auditoria). Mudança só via suporte/admin
 * auditado; reenvio com os mesmos valores é idempotente.
 */
export const RECIPIENT_LOCKED_FIELDS = [
  "document", "recipientName", "email", "phone", "pixKey", "pixKeyType",
];
export function changedRecipientFields(current = {}, next = {}) {
  const norm = (field, value) => {
    if (value === null || value === undefined || value === "") return null;
    const text = String(value).trim();
    if (field === "document" || field === "phone") return text.replace(/\D/g, "") || null;
    if (field === "email" || field === "pixKeyType") return text.toLowerCase();
    if (field === "pixKey") {
      const digits = text.replace(/\D/g, "");
      return /^[0-9.\-/ ]+$/.test(text) && [11, 14].includes(digits.length)
        ? digits : text.toLowerCase();
    }
    return text.replace(/\s+/g, " ").toLowerCase();
  };
  return RECIPIENT_LOCKED_FIELDS.filter((field) =>
    next[field] !== undefined && norm(field, current[field]) !== norm(field, next[field]));
}

/** Motivo específico do saldo (nunca erro genérico para o Booking). */
export function recipientBalanceStatus(recipient, productEnvironment = null) {
  if (!recipient?.externalRecipientId) return "recipient_not_onboarded";
  if (!isRecipientKycApproved(recipient, productEnvironment))
    return "recipient_kyc_not_approved";
  return "ok";
}
