// Zailom Pay — núcleo puro da realocação de split
// (POST /v1/charges/{id}/reallocate-split, migração 024).
// Sem banco, sem rede: validação do contrato, hash de idempotência e
// o plano de ajuste das fatias company/autonomous. A taxa Zailom
// (zailom_fee) nunca muda; company + autonomous + taxa = total.
// Valores em centavos inteiros; o corpo da API usa reais.
import { createHash } from "node:crypto";
import { ChargeError, fromMinor, toMinor } from "./charges-core.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const clean = (v, max = 200) =>
  typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;

function validateSide(value, type) {
  const label = type === "autonomous" ? "do profissional" : "da empresa";
  if (value === null || value === undefined) {
    if (type === "autonomous") return null;
    throw new ChargeError(
      "Informe a parte da empresa na nova divisão (pode ser zero).",
      400, "invalid_split_reallocation");
  }
  if (typeof value !== "object" || Array.isArray(value))
    throw new ChargeError(
      `Parte ${label} da nova divisão inválida.`, 400, "invalid_split_reallocation");
  const amountMinor = toMinor(value.amount);
  if (amountMinor === null)
    throw new ChargeError(
      `Valor ${label} inválido: use reais com até 2 casas decimais, sem valor negativo.`,
      400, "invalid_amount");
  const participantId = clean(value.participant_id, 80);
  const recipientId = clean(value.recipient_id, 160);
  if (amountMinor > 0) {
    if (!participantId || !UUID_RE.test(participantId))
      throw new ChargeError(
        `Quem recebe a parte ${label} precisa estar identificado (participant_id).`,
        400, "invalid_recipient");
    if (!recipientId)
      throw new ChargeError(
        `Quem recebe a parte ${label} precisa estar identificado (recipient_id).`,
        400, "invalid_recipient");
  }
  return { participantId, recipientId, amountMinor };
}

/**
 * Valida e normaliza o corpo:
 * { idempotency_key, company:{participant_id,recipient_id,amount},
 *   autonomous:{participant_id,recipient_id,amount}|null }
 * amount em reais. autonomous null = sem parte do profissional.
 * A chave também pode vir no header Idempotency-Key; se vier nos
 * dois lugares, precisa ser a mesma.
 */
export function validateReallocateInput(body, headerKey = null) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const bodyKey = clean(b.idempotency_key, 200);
  const header = clean(headerKey, 200);
  if (bodyKey && header && bodyKey !== header)
    throw new ChargeError(
      "A chave de idempotência do corpo é diferente da do header. Envie uma só.",
      400, "invalid_idempotency_key");
  const idempotencyKey = bodyKey ?? header;
  if (!idempotencyKey || !/^[A-Za-z0-9_.:-]{8,200}$/.test(idempotencyKey))
    throw new ChargeError(
      "Informe uma chave de idempotência estável para esta realocação.",
      400, "invalid_idempotency_key");
  return {
    idempotencyKey,
    company: validateSide(b.company, "company"),
    autonomous: validateSide(b.autonomous, "autonomous"),
  };
}

/** Hash estável: mesma chave + mesmo conteúdo = replay; outro = 409. */
export function reallocateRequestHash({ chargeId, company, autonomous }) {
  return createHash("sha256").update(JSON.stringify({
    charge_id: chargeId,
    company: {
      participant_id: company.participantId,
      recipient_id: company.recipientId,
      amount_minor: company.amountMinor,
    },
    autonomous: autonomous ? {
      participant_id: autonomous.participantId,
      recipient_id: autonomous.recipientId,
      amount_minor: autonomous.amountMinor,
    } : null,
  })).digest("hex");
}

const sideOf = (entry) => entry ? {
  participant_id: entry.participant_id ?? null,
  recipient_id: entry.external_recipient_id ?? null,
  amount_minor: Number(entry.amount_minor),
} : null;

/** Forma auditável (centavos) da divisão antes/depois. */
export function splitSnapshot({ company, autonomous, feeMinor }) {
  return {
    company: company ?? { participant_id: null, recipient_id: null, amount_minor: 0 },
    autonomous: autonomous ?? null,
    zailom_fee: { amount_minor: feeMinor },
  };
}

/** Forma pública (reais) de um snapshot auditável. */
export function publicSplitSnapshot(snapshot) {
  const side = (s) => s ? {
    participant_id: s.participant_id ?? null,
    recipient_id: s.recipient_id ?? null,
    amount: fromMinor(s.amount_minor),
  } : null;
  return {
    company: side(snapshot.company),
    autonomous: side(snapshot.autonomous),
    zailom_fee: { amount: fromMinor(snapshot.zailom_fee.amount_minor) },
  };
}

const CHARGE_STATUS_PT = {
  pending: "aguardando pagamento", paid: "paga", refunded: "estornada",
  cancelled: "cancelada", failed: "falhou", expired: "expirada",
  charged_back: "com chargeback",
};

/**
 * Plano da realocação sobre as fatias atuais.
 * - Só cobrança pending/paid; estornada/cancelada/etc. é 409.
 * - Fatias atuais precisam somar o total e estar num status só
 *   coerente com a cobrança (pending; paid; ou refund_pending com
 *   estorno em andamento — o hold é preservado nas fatias novas).
 * - Taxa intacta: company + autonomous novos = total - taxa atual.
 * - Quem recebe > 0 precisa de recebedor resolvido com KYC aprovado
 *   (recipients[type].kycApproved, provado pelo chamador no banco).
 * - Saldo negativo é permitido: quem já sacou e perde parte fica
 *   devendo no saldo interno; nada aqui bloqueia por saldo.
 * Retorna { feeMinor, entryStatus, previous, next, upserts, deletes,
 * lockParticipantIds } — upserts/deletes só de company/autonomous.
 */
export function planSplitReallocation({ charge, entries, input, recipients }) {
  if (!["pending", "paid"].includes(charge.status))
    throw new ChargeError(
      `Só é possível realocar a divisão de uma cobrança aguardando pagamento ou paga. ` +
      `Situação atual: ${CHARGE_STATUS_PT[charge.status] ?? charge.status}. Nada foi alterado.`,
      409, "split_reallocation_not_allowed");
  const totalMinor = Number(charge.amount_minor);
  const byType = new Map();
  for (const entry of entries) {
    if (byType.has(entry.beneficiary_type) ||
        !["company", "autonomous", "zailom_fee"].includes(entry.beneficiary_type))
      throw new ChargeError(
        "A divisão atual desta cobrança está inconsistente e não pode ser realocada automaticamente. Nada foi alterado.",
        409, "split_inconsistent");
    byType.set(entry.beneficiary_type, entry);
  }
  // Estorno parcial confirmado (ou retenção parcial em andamento)
  // congela a divisão: realocar trocaria o dono do já revertido/
  // retido e quebraria a proporção auditada. Hold integral de
  // estorno em processamento continua realocável (hold preservado).
  const fullyHeld = entries.length > 0 && entries.every((e) =>
    Number(e.refund_pending_amount_minor ?? 0) >=
      Number(e.amount_minor) - Number(e.refunded_amount_minor ?? 0) &&
    Number(e.refund_pending_amount_minor ?? 0) > 0);
  const hasPartialRefund = entries.some((e) =>
    Number(e.refunded_amount_minor ?? 0) > 0 ||
    (Number(e.refund_pending_amount_minor ?? 0) > 0 && !fullyHeld));
  if (hasPartialRefund)
    throw new ChargeError(
      "Esta cobrança já teve estorno parcial (ou tem um em andamento) e a divisão não pode mais ser realocada. Nada foi alterado.",
      409, "split_reallocation_not_allowed");
  const currentTotal = entries.reduce((sum, e) => sum + Number(e.amount_minor), 0);
  const statuses = new Set(entries.map((e) => e.status));
  const expected = charge.status === "pending" ? ["pending"] : ["paid", "refund_pending"];
  if (!entries.length || currentTotal !== totalMinor || statuses.size !== 1 ||
      !expected.includes([...statuses][0]))
    throw new ChargeError(
      "A divisão atual desta cobrança está inconsistente e não pode ser realocada automaticamente. Nada foi alterado.",
      409, "split_inconsistent");
  const entryStatus = [...statuses][0];
  const feeMinor = Number(byType.get("zailom_fee")?.amount_minor ?? 0);

  const companyMinor = input.company.amountMinor;
  const autonomousMinor = input.autonomous?.amountMinor ?? 0;
  if (companyMinor + autonomousMinor + feeMinor !== totalMinor)
    throw new ChargeError(
      "A nova divisão não fecha com o total da cobrança: empresa + profissional + taxa Zailom " +
      `(taxa atual de ${fromMinor(feeMinor).toFixed(2).replace(".", ",")}, que não muda) ` +
      "precisam somar o total. Nada foi alterado.",
      400, "split_mismatch");

  for (const type of ["company", "autonomous"]) {
    const side = input[type];
    if (!side || side.amountMinor <= 0) continue;
    const label = type === "autonomous" ? "O profissional" : "A empresa";
    const recipient = recipients?.[type] ?? null;
    if (!recipient)
      throw new ChargeError(
        `${label} ainda não concluiu o cadastro de recebedor. Nada foi alterado.`,
        422, "recipient_not_onboarded");
    if (!recipient.kycApproved)
      throw new ChargeError(
        `${label} ainda não teve o cadastro aprovado (KYC) para receber pagamentos. Nada foi alterado.`,
        422, "recipient_kyc_not_approved");
  }

  const previous = splitSnapshot({
    company: sideOf(byType.get("company")),
    autonomous: sideOf(byType.get("autonomous")),
    feeMinor,
  });
  const nextSide = (type) => {
    const side = input[type];
    return side && side.amountMinor > 0 ? {
      participant_id: side.participantId,
      recipient_id: side.recipientId,
      amount_minor: side.amountMinor,
    } : null;
  };
  const next = splitSnapshot({
    company: nextSide("company"), autonomous: nextSide("autonomous"), feeMinor,
  });
  const upserts = ["company", "autonomous"]
    .filter((type) => next[type]?.amount_minor > 0)
    .map((type) => ({ beneficiaryType: type, ...next[type] }));
  const deletes = ["company", "autonomous"]
    .filter((type) => !(next[type]?.amount_minor > 0));
  // Trava anti-saque de todos os afetados: quem tinha parte, quem
  // passa a ter e qualquer participante já ligado a uma fatia.
  const lockParticipantIds = [...new Set([
    ...entries.map((e) => e.participant_id).filter(Boolean),
    ...upserts.map((u) => u.participant_id),
  ])].sort();
  return { feeMinor, entryStatus, previous, next, upserts, deletes, lockParticipantIds };
}

/** Resposta pública: cobrança + divisão nova/anterior + auditoria. */
export function reallocateResponse(charge, audit, replayed) {
  return {
    id: charge.id,
    external_reference: charge.external_reference,
    status: charge.status,
    amount: fromMinor(charge.amount_minor),
    currency: charge.currency,
    split: publicSplitSnapshot(audit.new_split),
    previous_split: publicSplitSnapshot(audit.previous_split),
    reallocation: {
      id: audit.id,
      idempotency_key: audit.idempotency_key,
      replayed: Boolean(replayed),
      created_at: audit.created_at ? new Date(audit.created_at).toISOString() : null,
    },
    message: replayed
      ? "Esta realocação já tinha sido aplicada; nada foi alterado de novo."
      : "Divisão realocada. A taxa Zailom não mudou e os saldos já refletem a nova divisão.",
  };
}
