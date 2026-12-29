// Zailom Pay — API de cobranças do contrato com o Booking
// (docs/booking-contrato.md): POST/GET /v1/charges, estorno, checkout
// sandbox e webhook assinado de saída (outbox com retentativas).
//
// Auth: chave de produto existente (painel /panel/integracoes), escopos
// payments:write / payments:read. No Booking ela é ZAILOM_PAY_API_KEY.
// Erros sempre { error: { code, message } } com mensagem clara ao cliente.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { authenticateProductApiKey } from "./integrations.js";
import { getCurrentUser } from "./auth.js";
import {
  ChargeError, buildWebhookEvent, canTransition, chargeRequestHash,
  idempotencyDecision, publicCharge, signWebhookBody, splitEntries,
  validateChargeInput,
} from "./charges-core.js";
import { getChargeProvider } from "./providers/charge-provider.js";
import { syncRecipientFromProvider } from "./recipients-balance.js";
import {
  discardUnvalidatedCard, ensurePaymentCustomer, listSavedCardIds,
  recordSavedCard, validateSavedCardOwnership,
} from "./payment-methods.js";
import { z2payRequest } from "./providers/z2pay.js";
import {
  classifyProviderRefunds, mergeProviderRefundDetails, publicRefund,
  refundedMinorFromDetails, refundMessage, refundRequestHash,
  refundRetryDecision, validateRefundInput, REFUND_RETRY_WINDOW_MS,
} from "./refunds-core.js";
import {
  planSplitReallocation, reallocateRequestHash, reallocateResponse,
  validateReallocateInput,
} from "./reallocate-core.js";
import { isRecipientKycApproved } from "./z2pay-core.js";

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const sha = (v) => createHash("sha256").update(v).digest("hex");
const apiPublicUrl = () => (process.env.API_PUBLIC_URL ?? "http://localhost:3001").replace(/\/$/, "");

function sendError(reply, error) {
  if (error instanceof ChargeError)
    return reply.code(error.status).send({ error: { code: error.code, message: error.message } });
  throw error;
}

const CHARGE_COLUMNS = `id, product_id, environment, external_reference, amount_minor::text,
  currency, method, status, description, provider_code, provider_charge_id,
  provider_payment_id, provider_status,
  checkout_url, pix_qr_code, pix_payload, bank_slip_url, checkout_token_hash,
  external_customer_id, provider_customer_id, saved_card_id, saved_card,
  request_hash, paid_at, refunded_at, created_at, updated_at`;

async function findCharge(client, product, id) {
  const result = await client.query(
    `select ${CHARGE_COLUMNS} from public.zp_charges where id=$1 and product_id=$2`,
    [id, product.id]);
  return result.rows[0] ?? null;
}

/** Enfileira o webhook na mesma transação da mudança de status. */
async function enqueueWebhook(client, product, charge) {
  if (product.code !== "booking") return null; // destino configurado é o Booking
  const event = buildWebhookEvent({ eventId: `evt_${randomUUID()}`, charge });
  const saved = await client.query(
    `insert into public.zp_webhook_deliveries (charge_id, product_code, event_id, event_type, payload)
     values ($1,'booking',$2,$3,$4::jsonb) returning id,event_id`,
    [charge.id, event.id, event.type, JSON.stringify(event)]);
  return saved.rows[0];
}

/** Uma tentativa de entrega. 200 = recebido; outro código = retry depois. */
export async function attemptWebhookDelivery(pool, deliveryId, log) {
  const url = (process.env.BOOKING_WEBHOOK_URL ?? "").trim();
  const secret = (process.env.ZAILOM_PAY_WEBHOOK_SECRET ?? "").trim();
  const found = await pool.query(
    "select id,payload,attempts,status from public.zp_webhook_deliveries where id=$1", [deliveryId]);
  if (!found.rowCount || found.rows[0].status === "delivered") return { delivered: false, skipped: true };
  const delivery = found.rows[0];
  if (!url || !secret) {
    await pool.query(
      `update public.zp_webhook_deliveries set last_error=$2, next_attempt_at=now()+interval '5 minutes'
        where id=$1`,
      [deliveryId, "BOOKING_WEBHOOK_URL/ZAILOM_PAY_WEBHOOK_SECRET não configurados no Pay."]);
    return { delivered: false, configured: false };
  }
  const rawBody = JSON.stringify(delivery.payload);
  let httpStatus = null, errorMessage = null;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-zailom-pay-signature": signWebhookBody(rawBody, secret),
      },
      body: rawBody,
      signal: AbortSignal.timeout(10_000),
    });
    httpStatus = response.status;
    if (!response.ok) errorMessage = `Booking respondeu HTTP ${response.status}.`;
  } catch (error) {
    errorMessage = `Falha de rede ao entregar webhook: ${error.name}.`;
  }
  const attempts = delivery.attempts + 1;
  const delivered = httpStatus === 200;
  const exhausted = !delivered && attempts >= 12;
  const backoffSeconds = Math.min(3600, 30 * 2 ** Math.min(attempts, 7));
  await pool.query(
    `update public.zp_webhook_deliveries
        set attempts=$2, last_http_status=$3, last_error=$4,
            status=$5, delivered_at=case when $5='delivered' then now() else delivered_at end,
            next_attempt_at=now() + ($6 || ' seconds')::interval
      where id=$1`,
    [deliveryId, attempts, httpStatus, errorMessage,
     delivered ? "delivered" : exhausted ? "failed" : "pending", String(backoffSeconds)]);
  if (!delivered) log?.warn({ deliveryId, httpStatus, attempts }, "Booking webhook delivery failed");
  return { delivered, httpStatus, attempts };
}

export function startChargeWebhookWorker(pool, log) {
  const timer = setInterval(async () => {
    try {
      const due = await pool.query(
        `select id from public.zp_webhook_deliveries
          where status='pending' and next_attempt_at<=now()
          order by next_attempt_at limit 20`);
      for (const row of due.rows) await attemptWebhookDelivery(pool, row.id, log);
    } catch (error) {
      log?.error({ err: error }, "Charge webhook worker failed");
    }
  }, 30_000);
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * Aplica uma transição de status + divisão + webhook numa transação.
 * Pagamento confirmado (sandbox simulado ou webhook/consulta Z2PAY)
 * marca as fatias da divisão como pagas — é o crédito do saldo do
 * recebedor; estorno/chargeback reverte todas. Reaplicar o mesmo
 * status é no-op idempotente.
 */
export async function transitionCharge(pool, product, chargeId, toStatus, source, log) {
  const client = await pool.connect();
  let delivery = null, charge = null, changed = false;
  try {
    await client.query("begin");
    const found = await client.query(
      `select ${CHARGE_COLUMNS} from public.zp_charges where id=$1 and product_id=$2 for update`,
      [chargeId, product.id]);
    if (!found.rowCount) throw new ChargeError("Cobrança não encontrada.", 404, "charge_not_found");
    charge = found.rows[0];
    if (charge.status !== toStatus) {
      if (!canTransition(charge.status, toStatus))
        throw new ChargeError(
          `Não é possível mudar esta cobrança de ${charge.status} para ${toStatus}.`,
          409, "invalid_transition");
      const updated = await client.query(
        `update public.zp_charges set status=$2, updated_at=now(),
           paid_at=case when $2='paid' then coalesce(paid_at,now()) else paid_at end,
           refunded_at=case when $2 in ('refunded','charged_back') then coalesce(refunded_at,now()) else refunded_at end
         where id=$1 returning ${CHARGE_COLUMNS}`,
        [chargeId, toStatus]);
      charge = updated.rows[0];
      changed = true;
      if (toStatus === "paid" && ["sandbox", "z2pay"].includes(charge.provider_code))
        await client.query(
          `update public.zp_charge_split_entries
              set status='paid', paid_at=coalesce(paid_at,now()), updated_at=now()
            where charge_id=$1 and status='pending'`, [chargeId]);
      if (["refunded", "charged_back"].includes(toStatus))
        await client.query(
          `update public.zp_charge_split_entries
              set status='reversed', reversed_at=coalesce(reversed_at,now()), updated_at=now()
            where charge_id=$1 and status<>'reversed'`, [chargeId]);
      if (toStatus === "refunded")
        await client.query(
          `update public.zp_charge_refunds
              set status='refunded', refunded_amount_minor=amount_minor,
                  failure_code=null, failure_message=null,
                  next_attempt_at=null, lease_owner=null, lease_expires_at=null,
                  manual_queue_at=null,
                  completed_at=coalesce(completed_at,now()), updated_at=now()
            where charge_id=$1
              and (status='processing'
                   or (status='failed' and failure_code='refund_partial_failed'))`,
          [chargeId]);
      if (toStatus === "charged_back")
        await client.query(
          `update public.zp_charge_refunds
              set status='failed', failure_code='chargeback',
                  failure_message='O pagamento sofreu chargeback no provedor; a divisão de saldos foi revertida.',
                  next_attempt_at=null, lease_owner=null, lease_expires_at=null,
                  completed_at=coalesce(completed_at,now()), updated_at=now()
            where charge_id=$1 and status='processing'`,
          [chargeId]);
      if (["cancelled", "failed", "expired"].includes(toStatus))
        await client.query(
          `update public.zp_charge_split_entries
              set status='cancelled', updated_at=now()
            where charge_id=$1 and status='pending'`, [chargeId]);
      await client.query(
        `insert into public.zp_charge_status_events (charge_id, from_status, to_status, source)
         values ($1,$2,$3,$4)`,
        [chargeId, found.rows[0].status, toStatus, source]);
      delivery = await enqueueWebhook(client, product, charge);
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  let webhook = null;
  if (delivery) webhook = await attemptWebhookDelivery(pool, delivery.id, log);
  return { charge, changed, webhook };
}

/**
 * Resolve company_account_id/autonomous_account_id do contrato para o
 * recebedor do Pay: aceita participantId (uuid de POST /api/v1/recipients)
 * ou externalRecipientId (rec_...), sempre dentro do produto. No
 * provider z2pay, sincroniza o KYC antes (status active é a trava).
 */
async function resolveChargeRecipients(pool, product, input, providerCode) {
  const resolveOne = async ({ accountId, participantId, recipientId }) => {
    if (!accountId && !participantId && !recipientId) return null;
    // IDs explícitos precisam apontar para o mesmo recebedor. O
    // account_id legado pode ser participantId ou rec_.
    const conditions = [];
    const params = [product.id];
    const add = (condition, value) => { params.push(value); conditions.push(condition.replace("?", `$${params.length}`)); };
    if (participantId) add("p.id::text = ?", participantId);
    if (recipientId) add("r.external_recipient_id = ?", recipientId);
    if (accountId && accountId !== participantId && accountId !== recipientId)
      add("(p.id::text = ? or r.external_recipient_id = ?)", accountId), params.push(accountId);
    // A condição legada usa o mesmo valor duas vezes.
    if (accountId && accountId !== participantId && accountId !== recipientId)
      conditions[conditions.length - 1] =
        `(p.id::text = $${params.length - 1} or r.external_recipient_id = $${params.length})`;
    const result = await pool.query(
      `select p.id as participant_id, r.external_recipient_id, r.provider_status,
              coalesce(r.kyc_status, p.kyc_status)::text as kyc_status,
              r.kyc_verified_at, r.kyc_verification_source, r.kyc_environment
         from public.zp_product_organization_links l
         join public.zp_participants p on p.id = l.participant_id
         left join public.zp_provider_recipients r
           on r.participant_id = p.id and r.provider_code = 'z2pay'
        where l.product_id = $1
          and ${conditions.join(" and ")}
        limit 1`,
      params);
    if (!result.rowCount) return null;
    const row = result.rows[0];
    const recipient = {
      participantId: row.participant_id,
      externalRecipientId: row.external_recipient_id,
      providerStatus: row.provider_status,
      kycStatus: row.kyc_status,
      kycVerifiedAt: row.kyc_verified_at ?? null,
      kycVerificationSource: row.kyc_verification_source ?? null,
      kycEnvironment: row.kyc_environment ?? null,
      productEnvironment: product.environment,
    };
    if (providerCode === "z2pay" && recipient.externalRecipientId) {
      const synced = await syncRecipientFromProvider(
        pool, recipient.participantId, recipient.externalRecipientId)
        .catch(() => { throw new ChargeError(
          "Pagamento online indisponível no momento. Tente novamente mais tarde.",
          503, "charge_provider_not_ready"); });
      recipient.providerStatus = synced.providerStatus ?? recipient.providerStatus;
      recipient.kycStatus = synced.kycStatus ?? recipient.kycStatus;
      // Prova fresca do sync: sem ela, approved antigo/manual não vale.
      recipient.kycVerifiedAt = synced.kycProof ? new Date() : null;
      recipient.kycVerificationSource = synced.kycProof ? "z2pay_sync" : null;
      recipient.kycEnvironment = synced.kycProof ? synced.kycEnvironment : null;
    }
    return recipient;
  };
  return {
    company: await resolveOne({
      accountId: input.recipients.company_account_id,
      participantId: input.recipients.company_participant_id,
      recipientId: input.recipients.company_recipient_id,
    }),
    autonomous: await resolveOne({
      accountId: input.recipients.autonomous_account_id,
      participantId: input.recipients.autonomous_participant_id,
      recipientId: input.recipients.autonomous_recipient_id,
    }),
  };
}


// ---------------------------------------------------------------------------
// Estorno integral (cancelamento pago online): registro auditável em
// zp_charge_refunds (migração 022), retenção da divisão desde o pedido
// e reversão só com prova do provedor. Ver refunds-core.js.
// ---------------------------------------------------------------------------

const REFUND_COLUMNS = `id, charge_id, product_id, environment, idempotency_key,
  request_hash, amount_minor::text, currency, reason, status, provider_code,
  provider_refund_ids, provider_status, refunded_amount_minor::text,
  failure_code, failure_message, attempts, last_attempt_at, completed_at,
  created_at, updated_at, provider_idempotency_key, provider_refund_details,
  provider_http_status, last_error_code, last_error_message, retry_count,
  next_attempt_at, retry_deadline_at, lease_owner, lease_expires_at,
  manual_queue_at`;

const CHARGE_STATUS_PT = {
  pending: "aguardando pagamento", paid: "paga", refunded: "estornada",
  cancelled: "cancelada", failed: "falhou", expired: "expirada",
  charged_back: "com chargeback",
};

/** Resolve a cobrança por uuid do Pay, txn_/pay_ da Z2PAY ou referência externa. */
async function findChargeByRef(client, product, ref) {
  if (typeof ref !== "string" || !ref.trim()) return null;
  const value = ref.trim();
  const conditions = [];
  const params = [product.id];
  const add = (condition) => { params.push(value); conditions.push(condition.replace("?", `$${params.length}`)); };
  if (uuidRe.test(value)) add("id = ?::uuid");
  if (value.startsWith("txn_")) add("provider_charge_id = ?");
  if (value.startsWith("pay_")) add("provider_payment_id = ?");
  add("external_reference = ?");
  const result = await client.query(
    `select ${CHARGE_COLUMNS} from public.zp_charges
      where product_id = $1 and (${conditions.join(" or ")})
      order by created_at desc limit 1`,
    params);
  return result.rows[0] ?? null;
}

async function latestRefund(client, chargeId) {
  const result = await client.query(
    `select ${REFUND_COLUMNS} from public.zp_charge_refunds
      where charge_id = $1 order by created_at desc limit 1`,
    [chargeId]);
  return result.rows[0] ?? null;
}

/** Retém as fatias: fora do saldo sacável enquanto o estorno anda. */
async function holdSplitForRefund(client, charge) {
  const participants = await client.query(
    `select distinct participant_id from public.zp_charge_split_entries
      where charge_id = $1 and participant_id is not null
      order by participant_id`,
    [charge.id]);
  // Mesma trava do saque/reserva: retenção e saque novo não disputam
  // o mesmo saldo em transações concorrentes.
  for (const row of participants.rows)
    await client.query("select pg_advisory_xact_lock(hashtext($1))",
      [`withdrawal:${row.participant_id}:${charge.environment}`]);
  await client.query(
    `update public.zp_charge_split_entries
        set status = 'refund_pending', updated_at = now()
      where charge_id = $1 and status in ('paid', 'pending')`,
    [charge.id]);
}

/**
 * Cria (ou devolve) a tentativa de estorno numa transação, já com a
 * divisão retida. Mesma chave + mesmo conteúdo = replay da MESMA
 * linha (inclusive failed com retry agendado: o worker retenta nela,
 * replay não fica preso nem duplica); mesma chave + outro conteúdo
 * = 409; estorno vivo ou failed-com-retry com outra chave = devolve
 * o existente. Cobrança já estornada devolve refunded sem nova
 * chamada — mesmo se a chave apontava p/ uma tentativa failed.
 */
async function claimRefund(pool, product, chargeRef, input) {
  let idempotencyKey = null, requestHash = null;
  const client = await pool.connect();
  try {
    await client.query("begin");
    const found = await findChargeByRef(client, product, chargeRef);
    if (!found) throw new ChargeError("Cobrança não encontrada.", 404, "charge_not_found");
    const locked = await client.query(
      `select ${CHARGE_COLUMNS} from public.zp_charges where id = $1 for update`,
      [found.id]);
    const charge = locked.rows[0];
    const amountMinor = Number(charge.amount_minor);
    if (input.amountMinor != null && input.amountMinor !== amountMinor)
      throw new ChargeError(
        "Este contrato estorna o valor integral da cobrança. Informe o valor total pago ou omita o valor.",
        422, "refund_amount_not_supported");
    idempotencyKey = input.idempotencyKey ?? `refund:${charge.id}`;
    requestHash = refundRequestHash({
      chargeId: charge.id, amountMinor, reason: input.reason,
    });
    const byKey = await client.query(
      `select ${REFUND_COLUMNS} from public.zp_charge_refunds
        where product_id = $1 and environment = $2 and idempotency_key = $3`,
      [product.id, product.environment, idempotencyKey]);
    if (byKey.rowCount && byKey.rows[0].request_hash !== requestHash)
      throw new ChargeError(
        "Esta chave de idempotência já foi usada com dados diferentes.",
        409, "idempotency_conflict");
    if (charge.status === "refunded") {
      // Replay devolve refunded: fecha processing órfão e nunca
      // devolve o failed antigo de uma cobrança já estornada.
      await client.query(
        `update public.zp_charge_refunds
            set status='refunded', refunded_amount_minor=amount_minor,
                failure_code=null, failure_message=null, next_attempt_at=null,
                lease_owner=null, lease_expires_at=null, manual_queue_at=null,
                completed_at=coalesce(completed_at,now()), updated_at=now()
          where charge_id=$1 and status='processing'`, [charge.id]);
      const done = await client.query(
        `select ${REFUND_COLUMNS} from public.zp_charge_refunds
          where charge_id=$1 and status='refunded'
          order by created_at desc limit 1`, [charge.id]);
      if (done.rowCount) {
        await client.query("commit");
        return { charge, refund: done.rows[0], replay: true };
      }
      if (byKey.rowCount) {
        const updated = await client.query(
          `update public.zp_charge_refunds
              set status='refunded', refunded_amount_minor=amount_minor,
                  failure_code=null, failure_message=null, next_attempt_at=null,
                  lease_owner=null, lease_expires_at=null, manual_queue_at=null,
                  completed_at=coalesce(completed_at,now()), updated_at=now()
            where id=$1 returning ${REFUND_COLUMNS}`, [byKey.rows[0].id]);
        await client.query("commit");
        return { charge, refund: updated.rows[0], replay: true };
      }
      const refundId = randomUUID();
      const inserted = await client.query(
        `insert into public.zp_charge_refunds
           (id, charge_id, product_id, environment, idempotency_key, request_hash,
            amount_minor, currency, reason, status, provider_code,
            provider_idempotency_key, refunded_amount_minor, completed_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'refunded',$10,$11,$7,now())
         returning ${REFUND_COLUMNS}`,
        [refundId, charge.id, product.id, product.environment, idempotencyKey,
         requestHash, amountMinor, charge.currency, input.reason,
         charge.provider_code, `refund:${refundId}`]);
      await client.query("commit");
      return { charge, refund: inserted.rows[0], replay: true };
    }
    if (byKey.rowCount) {
      await client.query("commit");
      return { charge, refund: byKey.rows[0], replay: true };
    }
    if (charge.status !== "paid")
      throw new ChargeError(
        `Só é possível estornar uma cobrança paga. Situação atual: ${CHARGE_STATUS_PT[charge.status] ?? charge.status}. Nada foi devolvido.`,
        409, "invalid_transition");
    // Vivo (processing/refunded) ou failed com retry automático
    // agendado: mesma obrigação, devolve a linha existente.
    const live = await client.query(
      `select ${REFUND_COLUMNS} from public.zp_charge_refunds
        where charge_id = $1
          and (status in ('processing', 'refunded')
               or (status = 'failed' and next_attempt_at is not null))
        order by created_at desc limit 1`,
      [charge.id]);
    if (live.rowCount) {
      await client.query("commit");
      return { charge, refund: live.rows[0], replay: true };
    }
    const refundId = randomUUID();
    const inserted = await client.query(
      `insert into public.zp_charge_refunds
         (id, charge_id, product_id, environment, idempotency_key, request_hash,
          amount_minor, currency, reason, status, provider_code,
          provider_idempotency_key, next_attempt_at, retry_deadline_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'processing',$10,$11,now(),
               now() + ($12 || ' milliseconds')::interval)
       returning ${REFUND_COLUMNS}`,
      [refundId, charge.id, product.id, product.environment, idempotencyKey,
       requestHash, amountMinor, charge.currency, input.reason,
       charge.provider_code, `refund:${refundId}`,
       String(REFUND_RETRY_WINDOW_MS)]);
    await holdSplitForRefund(client, charge);
    await client.query("commit");
    return { charge, refund: inserted.rows[0], replay: false };
  } catch (error) {
    await client.query("rollback").catch(() => {});
    // Corrida com a mesma chave em outra cobrança: replay/conflito,
    // nunca erro cru de constraint para o Booking.
    if (error.code === "23505" && idempotencyKey) {
      const winner = await pool.query(
        `select ${REFUND_COLUMNS} from public.zp_charge_refunds
          where product_id = $1 and environment = $2 and idempotency_key = $3`,
        [product.id, product.environment, idempotencyKey]);
      if (winner.rowCount) {
        if (winner.rows[0].request_hash !== requestHash)
          throw new ChargeError(
            "Esta chave de idempotência já foi usada com dados diferentes.",
            409, "idempotency_conflict");
        const charge = await findCharge(pool, product, winner.rows[0].charge_id);
        return { charge, refund: winner.rows[0], replay: true };
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Total já devolvido da cobrança, somando por rfd_ distinto entre
 * todas as linhas (o mesmo rfd_ em duas linhas conta uma vez).
 * Linha legada sem detalhes usa refunded_amount_minor, salvo se os
 * rfd_ dela já aparecem devolvidos nos detalhes de outra linha.
 */
async function totalRefundedMinor(client, chargeId) {
  const rows = await client.query(
    `select provider_refund_ids, provider_refund_details,
            refunded_amount_minor::text
       from public.zp_charge_refunds where charge_id = $1`, [chargeId]);
  const details = mergeProviderRefundDetails([],
    rows.rows.flatMap((r) => r.provider_refund_details ?? []));
  const refundedIds = new Set(details
    .filter((d) => d.status === "refunded").map((d) => d.id));
  let total = refundedMinorFromDetails(details);
  for (const row of rows.rows) {
    const own = refundedMinorFromDetails(row.provider_refund_details ?? []);
    const legacy = Number(row.refunded_amount_minor ?? 0);
    const ids = Array.isArray(row.provider_refund_ids)
      ? row.provider_refund_ids : [];
    if (legacy > own && !ids.some((id) => refundedIds.has(id)))
      total += legacy - own;
  }
  return total;
}

/**
 * Webhook terminal refund.failed p/ o Booking. O contrato atual só
 * lista charge.* — enviar tipo novo sem o Booking tratar poderia
 * quebrar a entrega; por isso só com
 * ZAILOM_PAY_REFUND_FAILED_WEBHOOK=true (ligar após o handler do
 * Booking aceitar refund.failed). Envelope igual ao charge.* +
 * refund {status:failed, failure_code, message}.
 */
async function enqueueRefundFailedWebhook(client, product, charge, refund) {
  if (product.code !== "booking") return null;
  if (process.env.ZAILOM_PAY_REFUND_FAILED_WEBHOOK !== "true") return null;
  const event = {
    id: `evt_${randomUUID()}`,
    type: "refund.failed",
    charge: {
      id: charge.id,
      external_reference: charge.external_reference,
      status: charge.status,
      amount: publicCharge(charge).amount,
      paid_at: charge.paid_at ? new Date(charge.paid_at).toISOString() : null,
    },
    refund: publicRefund(refund),
  };
  const saved = await client.query(
    `insert into public.zp_webhook_deliveries (charge_id, product_code, event_id, event_type, payload)
     values ($1,'booking',$2,$3,$4::jsonb) returning id,event_id`,
    [charge.id, event.id, event.type, JSON.stringify(event)]);
  return saved.rows[0];
}

/**
 * Grava o desfecho do provedor na linha do estorno.
 * - refunded (prova cobrindo o total): cobrança estornada + divisão
 *   revertida + webhook charge.refunded (transitionCharge).
 * - ambíguo/transitório ou failed terminal ainda com retry: fica
 *   processing, hold mantido, next_attempt_at pelo backoff
 *   (30s,1m,2m,5m,15m,30m,1h + jitter, Retry-After prevalece) e
 *   erro/http persistidos. failed terminal retenta no máx. 3x.
 * - janela de 24h esgotada / não-retryável sem prova terminal:
 *   fila manual (manual_queue_at), hold mantido, alerta em log.
 * - failed definitivo só com prova terminal e retries esgotados;
 *   hold libera apenas se o total devolvido (por rfd_) for zero e
 *   não houver outra linha viva — parcial nunca libera.
 */
export async function finalizeRefund(pool, product, refundId, outcome, log) {
  // Parcial disfarçado de refunded não fecha o integral.
  if (outcome.status === "refunded" && outcome.refundedMinor != null &&
      outcome.refundedMinor > 0) {
    const found = await pool.query(
      `select ${REFUND_COLUMNS} from public.zp_charge_refunds where id = $1`,
      [refundId]);
    if (!found.rowCount) throw new ChargeError("Estorno não encontrado.", 404, "refund_not_found");
    const already = await totalRefundedMinor(pool, found.rows[0].charge_id);
    const detailsSum = refundedMinorFromDetails(outcome.providerRefundDetails ?? []);
    const proven = Math.max(already, detailsSum,
      already + (detailsSum ? 0 : outcome.refundedMinor));
    if (proven < Number(found.rows[0].amount_minor))
      outcome = { ...outcome, status: "processing", retryable: true,
        partial: true, code: "refund_partial_processing",
        message: "Parte do valor já foi devolvida e o restante do estorno segue em andamento. O saldo continua retido." };
  }
  if (outcome.status === "refunded") {
    const found = await pool.query(
      `select ${REFUND_COLUMNS} from public.zp_charge_refunds where id = $1`,
      [refundId]);
    if (!found.rowCount) throw new ChargeError("Estorno não encontrado.", 404, "refund_not_found");
    const refund = found.rows[0];
    if (refund.status !== "refunded") {
      const details = mergeProviderRefundDetails(
        refund.provider_refund_details, outcome.providerRefundDetails);
      const ids = [...new Set([
        ...(refund.provider_refund_ids ?? []),
        ...(outcome.providerRefundIds ?? []),
        ...details.map((d) => d.id),
      ])];
      await pool.query(
        `update public.zp_charge_refunds
            set provider_refund_ids = $2::jsonb,
                provider_refund_details = $3::jsonb,
                provider_status = coalesce($4, provider_status),
                provider_http_status = coalesce($5, provider_http_status),
                updated_at = now()
          where id = $1`,
        [refundId, JSON.stringify(ids), JSON.stringify(details),
         outcome.providerStatus ?? null, outcome.providerHttpStatus ?? null]);
      await transitionCharge(pool, product, refund.charge_id, "refunded", "provider_webhook", log);
      await pool.query(
        `update public.zp_charge_refunds
            set status='refunded', refunded_amount_minor=amount_minor,
                failure_code=null, failure_message=null,
                next_attempt_at=null, lease_owner=null, lease_expires_at=null,
                manual_queue_at=null, last_error_code=null, last_error_message=null,
                completed_at=coalesce(completed_at,now()), updated_at=now()
          where id = $1 and status <> 'refunded'`,
        [refundId]);
    }
    const charge = await findCharge(pool, product, refund.charge_id);
    const done = await pool.query(
      `select ${REFUND_COLUMNS} from public.zp_charge_refunds where id = $1`,
      [refundId]);
    return { charge, refund: done.rows[0] };
  }
  const client = await pool.connect();
  let delivery = null;
  try {
    await client.query("begin");
    const locked = await client.query(
      `select ${REFUND_COLUMNS} from public.zp_charge_refunds where id = $1 for update`,
      [refundId]);
    if (!locked.rowCount) throw new ChargeError("Estorno não encontrado.", 404, "refund_not_found");
    const refund = locked.rows[0];
    // Terminal já gravado não reabre por webhook repetido; failed com
    // retry agendado (next_attempt_at) ainda aceita desfecho novo.
    if (refund.status === "refunded" ||
        (refund.status === "failed" && refund.next_attempt_at == null)) {
      await client.query("commit");
      const charge = await findCharge(pool, product, refund.charge_id);
      return { charge, refund };
    }
    const details = mergeProviderRefundDetails(
      refund.provider_refund_details, outcome.providerRefundDetails);
    const ids = [...new Set([
      ...(refund.provider_refund_ids ?? []),
      ...(outcome.providerRefundIds ?? []),
      ...details.map((d) => d.id),
    ])];
    const ownRefunded = Math.max(
      refundedMinorFromDetails(details),
      Number(refund.refunded_amount_minor ?? 0),
      Number(outcome.refundedMinor ?? 0) > 0 && !details.length
        ? Number(outcome.refundedMinor) : 0);
    const deadlineAt = refund.retry_deadline_at
      ? new Date(refund.retry_deadline_at).getTime()
      : new Date(refund.created_at).getTime() + REFUND_RETRY_WINDOW_MS;
    const decision = refundRetryDecision({
      outcome, retryCount: Number(refund.retry_count ?? 0),
      now: Date.now(), deadlineAt,
    });
    const errorCode = outcome.providerErrorCode ?? outcome.code ?? null;
    const errorMessage = String(outcome.message ?? "").slice(0, 500) || null;
    let updated;
    if (decision.action === "retry") {
      const nextAt = new Date(Math.min(
        Date.now() + decision.delaySeconds * 1000,
        Math.max(deadlineAt, Date.now() + 5000)));
      updated = await client.query(
        `update public.zp_charge_refunds
            set status = 'processing',
                provider_refund_ids = $2::jsonb,
                provider_refund_details = $3::jsonb,
                provider_status = coalesce($4, provider_status),
                refunded_amount_minor = greatest(refunded_amount_minor, $5),
                failure_code = $6, failure_message = $7,
                provider_http_status = coalesce($8, provider_http_status),
                last_error_code = $9, last_error_message = $7,
                retry_count = retry_count + 1,
                next_attempt_at = $10,
                retry_deadline_at = coalesce(retry_deadline_at, $11),
                lease_owner = null, lease_expires_at = null,
                manual_queue_at = null, completed_at = null,
                updated_at = now()
          where id = $1 returning ${REFUND_COLUMNS}`,
        [refundId, JSON.stringify(ids), JSON.stringify(details),
         outcome.providerStatus ?? null, ownRefunded,
         outcome.code ?? null, errorMessage,
         outcome.providerHttpStatus ?? null, errorCode,
         nextAt, new Date(deadlineAt)]);
    } else if (decision.action === "manual") {
      updated = await client.query(
        `update public.zp_charge_refunds
            set status = 'processing',
                provider_refund_ids = $2::jsonb,
                provider_refund_details = $3::jsonb,
                provider_status = coalesce($4, provider_status),
                refunded_amount_minor = greatest(refunded_amount_minor, $5),
                failure_code = $6, failure_message = $7,
                provider_http_status = coalesce($8, provider_http_status),
                last_error_code = $9, last_error_message = $10,
                next_attempt_at = null,
                lease_owner = null, lease_expires_at = null,
                manual_queue_at = coalesce(manual_queue_at, now()),
                completed_at = null, updated_at = now()
          where id = $1 returning ${REFUND_COLUMNS}`,
        [refundId, JSON.stringify(ids), JSON.stringify(details),
         outcome.providerStatus ?? null, ownRefunded,
         outcome.code ?? "refund_manual_review",
         "O estorno aguarda revisão manual: ainda não foi possível confirmar o desfecho no provedor. O saldo segue retido (não sacável).",
         outcome.providerHttpStatus ?? null, errorCode, errorMessage]);
      log?.warn({ refundId, chargeId: refund.charge_id, code: errorCode,
        httpStatus: outcome.providerHttpStatus ?? null, reason: decision.reason },
        "Refund moved to manual queue; hold kept");
    } else { // failed definitivo
      updated = await client.query(
        `update public.zp_charge_refunds
            set status = 'failed',
                provider_refund_ids = $2::jsonb,
                provider_refund_details = $3::jsonb,
                provider_status = coalesce($4, provider_status),
                refunded_amount_minor = greatest(refunded_amount_minor, $5),
                failure_code = $6, failure_message = $7,
                provider_http_status = coalesce($8, provider_http_status),
                last_error_code = $9, last_error_message = $7,
                next_attempt_at = null,
                lease_owner = null, lease_expires_at = null,
                manual_queue_at = null,
                completed_at = now(), updated_at = now()
          where id = $1 returning ${REFUND_COLUMNS}`,
        [refundId, JSON.stringify(ids), JSON.stringify(details),
         outcome.providerStatus ?? null, ownRefunded,
         outcome.code ?? "refund_refused", errorMessage,
         outcome.providerHttpStatus ?? null, errorCode]);
      const total = await totalRefundedMinor(client, refund.charge_id);
      const liveOther = await client.query(
        `select 1 from public.zp_charge_refunds
          where charge_id = $1 and id <> $2
            and (status = 'processing'
                 or (status = 'failed' and next_attempt_at is not null))
          limit 1`, [refund.charge_id, refundId]);
      if (total === 0 && !liveOther.rowCount)
        await client.query(
          `update public.zp_charge_split_entries
              set status = 'paid', updated_at = now()
            where charge_id = $1 and status = 'refund_pending'`,
          [refund.charge_id]);
      const chargeRow = await findCharge(client, product, refund.charge_id);
      delivery = await enqueueRefundFailedWebhook(
        client, product, chargeRow, updated.rows[0]);
      log?.warn({ refundId, chargeId: refund.charge_id, code: errorCode,
        httpStatus: outcome.providerHttpStatus ?? null, totalRefundedMinor: total },
        "Refund failed terminally");
    }
    await client.query("commit");
    const charge = await findCharge(pool, product, refund.charge_id);
    if (delivery) await attemptWebhookDelivery(pool, delivery.id, log)
      .catch(() => null);
    return { charge, refund: updated.rows[0] };
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// Circuit breaker + token bucket do provedor de estorno: 429 abre o
// circuito pelo Retry-After/backoff e nenhuma chamada nova sai até
// fechar; chamadas espaçadas evitam rajada do worker/replay.
const refundProviderGate = { openUntil: 0, lastCallAt: 0 };
const REFUND_PROVIDER_MIN_GAP_MS = 200;
async function waitRefundProviderSlot() {
  const now = Date.now();
  const wait = Math.max(0,
    refundProviderGate.lastCallAt + REFUND_PROVIDER_MIN_GAP_MS - now);
  if (wait > 0) await new Promise((r) => setTimeout(r, Math.min(wait, 5000)));
  refundProviderGate.lastCallAt = Date.now();
}
function noteRefundProviderOutcome(outcome) {
  if (outcome?.providerHttpStatus === 429 || outcome?.code === "refund_rate_limited") {
    const seconds = outcome.retryAfterSeconds > 0 ? outcome.retryAfterSeconds : 60;
    refundProviderGate.openUntil = Math.max(
      refundProviderGate.openUntil, Date.now() + seconds * 1000);
  }
}

const ambiguousOutcome = (error) => ({
  status: "processing", retryable: true, code: "refund_confirmation_pending",
  providerRefundIds: [], providerStatus: null, refundedMinor: 0,
  providerHttpStatus: Number.isInteger(error?.status) ? error.status : null,
  providerErrorCode: typeof error?.code === "string" ? error.code : null,
  retryAfterSeconds: error?.retryAfterSeconds ?? null,
  message: "Ainda não foi possível confirmar o desfecho do estorno no provedor. O saldo segue retido e a confirmação será repetida automaticamente sem duplicar.",
});

/**
 * Executa a linha do estorno com lease (uma execução por vez entre
 * replay do Booking, polling e worker). Reconcilia ANTES de re-POST:
 * rfd_ conhecido é consultado; sem rfd_ e já tentado, a transação é
 * consultada — re-POST só se nada foi criado/provado, sempre na
 * mesma linha e mesma chave do provedor, pedindo só o restante
 * (total por rfd_ já devolvido descontado). Antes do horário
 * agendado (next_attempt_at) ou com lease de outro, devolve a linha
 * como está, sem chamar o provedor.
 */
async function executeRefund(pool, product, charge, refund, log, opts = {}) {
  if (refund.status !== "processing") return { charge, refund };
  if (charge.status === "refunded")
    return finalizeRefund(pool, product, refund.id,
      { status: "refunded", providerRefundIds: refund.provider_refund_ids ?? [],
        refundedMinor: Number(charge.amount_minor) }, log);
  const dueAt = refund.next_attempt_at
    ? new Date(refund.next_attempt_at).getTime() : 0;
  if (!opts.leaseOwner && dueAt > Date.now()) return { charge, refund };
  const provider = getChargeProvider();
  if (provider.code !== charge.provider_code) {
    return finalizeRefund(pool, product, refund.id, {
      status: "processing", retryable: true,
      code: "charge_provider_not_ready", providerRefundIds: [],
      providerStatus: null, refundedMinor: 0, providerHttpStatus: null,
      message: "Estorno aguardando o provedor ficar disponível. O saldo segue retido e a tentativa será repetida automaticamente.",
    }, log);
  }
  try {
    provider.assertUsable(product);
  } catch {
    return finalizeRefund(pool, product, refund.id, {
      status: "processing", retryable: true,
      code: "charge_provider_not_ready", providerRefundIds: [],
      providerStatus: null, refundedMinor: 0, providerHttpStatus: null,
      message: "Estorno aguardando o provedor ficar disponível. O saldo segue retido e a tentativa será repetida automaticamente.",
    }, log);
  }
  if (refundProviderGate.openUntil > Date.now())
    return finalizeRefund(pool, product, refund.id, {
      status: "processing", retryable: true, code: "refund_rate_limited",
      providerRefundIds: refund.provider_refund_ids ?? [],
      providerStatus: refund.provider_status ?? null, refundedMinor: 0,
      providerHttpStatus: 429,
      retryAfterSeconds: Math.ceil(
        (refundProviderGate.openUntil - Date.now()) / 1000),
      message: "O provedor pediu uma pausa nas tentativas de estorno. O saldo segue retido e a confirmação será repetida automaticamente sem duplicar.",
    }, log);
  // Lease de execução: quem não pega, não executa (sem duplicar).
  const leaseOwner = opts.leaseOwner ?? randomUUID();
  const leased = await pool.query(
    `update public.zp_charge_refunds
        set lease_owner = $2, lease_expires_at = now() + interval '2 minutes',
            attempts = attempts + 1, last_attempt_at = now(), updated_at = now()
      where id = $1 and status = 'processing'
        and (lease_owner = $2 or lease_expires_at is null
             or lease_expires_at <= now())
      returning ${REFUND_COLUMNS}`,
    [refund.id, leaseOwner]);
  if (!leased.rowCount) {
    const current = await pool.query(
      `select ${REFUND_COLUMNS} from public.zp_charge_refunds where id = $1`,
      [refund.id]);
    return { charge, refund: current.rows[0] ?? refund };
  }
  refund = leased.rows[0];
  const totalMinor = Number(charge.amount_minor);
  const alreadyRefunded = await totalRefundedMinor(pool, charge.id);
  const remainingMinor = Math.max(1, totalMinor - alreadyRefunded);
  let outcome = null;
  try {
    const ids = Array.isArray(refund.provider_refund_ids)
      ? refund.provider_refund_ids : [];
    if (ids.length && typeof provider.fetchRefundStatus === "function") {
      await waitRefundProviderSlot();
      const outcomes = [];
      for (const id of ids)
        outcomes.push(await provider.fetchRefundStatus(id, remainingMinor));
      const merged = classifyProviderRefunds(
        outcomes.flatMap((o) => o.providerRefundDetails?.length
          ? o.providerRefundDetails.map((d) => ({
              id: d.id, status: d.status, amount: d.amount_minor }))
          : (o.providerRefundIds ?? []).map((id) => ({
              id, status: o.providerStatus?.split(",")[0] ?? o.status,
              amount: o.refundedMinor }))),
        remainingMinor);
      // rfd_ em andamento/refunded/parcial: reconcilia sem re-POST.
      // Todos terminais falhos: cai p/ o POST do restante abaixo.
      if (merged.status !== "failed") outcome = merged;
      else if (merged.refundedMinor > 0) outcome = null; // POST só o restante
    } else if (Number(refund.attempts) > 1 &&
        typeof provider.fetchChargeRefundState === "function") {
      await waitRefundProviderSlot();
      const state = await provider.fetchChargeRefundState(
        charge.provider_charge_id, remainingMinor);
      if (state?.outcome) outcome = state.outcome;
      // outcome null = nada criado/provado: re-POST mesma chave.
    }
    if (!outcome) {
      await waitRefundProviderSlot();
      outcome = await provider.refundCharge({
        charge, reason: refund.reason,
        idempotencyKey: refund.provider_idempotency_key ?? `refund:${refund.id}`,
        amountMinor: remainingMinor,
      });
    }
  } catch (error) {
    outcome = ambiguousOutcome(error);
    log?.warn({ code: outcome.providerErrorCode, httpStatus: outcome.providerHttpStatus,
      refundId: refund.id }, "Refund provider call ambiguous; keeping processing");
  }
  noteRefundProviderOutcome(outcome);
  return finalizeRefund(pool, product, refund.id, outcome, log);
}

/** Reconcilia processing pela consulta (polling), sem forçar POST fora de hora. */
async function reconcileRefund(pool, product, charge, refund, log) {
  if (!refund || refund.status !== "processing") return { charge, refund };
  if (charge.status === "refunded")
    return finalizeRefund(pool, product, refund.id,
      { status: "refunded", providerRefundIds: refund.provider_refund_ids ?? [],
        refundedMinor: Number(charge.amount_minor) }, log);
  // executeRefund reconcilia antes de re-POST e respeita lease/horário.
  return executeRefund(pool, product, charge, refund, log).catch(() => ({ charge, refund }));
}

/**
 * Worker de retry do estorno: lote pequeno com SKIP LOCKED, lease
 * por linha, concorrência 2 e o gate do provedor (token bucket +
 * circuit breaker 429 em executeRefund). Pega processing vencido
 * (inclusive sem rfd_, preso) e failed com retry agendado (reativa
 * a mesma linha e retém a divisão de novo antes de executar).
 * Fila manual (manual_queue_at) não é executada sozinha.
 */
export function startRefundRetryWorker(pool, log, opts = {}) {
  const intervalMs = opts.intervalMs ?? 10_000;
  const batchSize = Math.min(Math.max(opts.batchSize ?? 5, 1), 20);
  const concurrency = Math.min(Math.max(opts.concurrency ?? 2, 1), 5);
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    const leaseOwner = randomUUID();
    try {
      const client = await pool.connect();
      let claimed = [];
      try {
        await client.query("begin");
        const picked = await client.query(
          `select r.id, r.charge_id, r.status, r.product_id, r.environment
             from public.zp_charge_refunds r
            where r.manual_queue_at is null
              and (r.lease_expires_at is null or r.lease_expires_at <= now())
              and ((r.status = 'processing'
                    and coalesce(r.next_attempt_at, r.created_at) <= now())
                   or (r.status = 'failed' and r.next_attempt_at is not null
                       and r.next_attempt_at <= now()))
            order by coalesce(r.next_attempt_at, r.created_at)
            limit $1
            for update skip locked`, [batchSize]);
        for (const row of picked.rows) {
          if (row.status === "failed") {
            const liveOther = await client.query(
              `select 1 from public.zp_charge_refunds
                where charge_id = $1 and id <> $2 and status = 'processing'
                limit 1`, [row.charge_id, row.id]);
            if (liveOther.rowCount) {
              // Outra linha viva assumiu a obrigação: esta para.
              await client.query(
                `update public.zp_charge_refunds
                    set next_attempt_at = null, updated_at = now()
                  where id = $1`, [row.id]);
              continue;
            }
            const chargeRow = await client.query(
              `select ${CHARGE_COLUMNS} from public.zp_charges
                where id = $1 for update`, [row.charge_id]);
            if (!chargeRow.rowCount || chargeRow.rows[0].status !== "paid")
              continue;
            await holdSplitForRefund(client, chargeRow.rows[0]);
            await client.query(
              `update public.zp_charge_refunds
                  set status = 'processing', completed_at = null,
                      lease_owner = $2,
                      lease_expires_at = now() + interval '2 minutes',
                      updated_at = now()
                where id = $1`, [row.id, leaseOwner]);
          } else {
            const chargeRow = await client.query(
              `select ${CHARGE_COLUMNS} from public.zp_charges
                where id = $1 for update`, [row.charge_id]);
            if (chargeRow.rowCount && chargeRow.rows[0].status === "paid")
              await holdSplitForRefund(client, chargeRow.rows[0]);
            await client.query(
              `update public.zp_charge_refunds
                  set lease_owner = $2,
                      lease_expires_at = now() + interval '2 minutes',
                      updated_at = now()
                where id = $1`, [row.id, leaseOwner]);
          }
          claimed.push(row);
        }
        await client.query("commit");
      } catch (error) {
        await client.query("rollback").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
      const queue = [...claimed];
      const runOne = async () => {
        while (queue.length) {
          const row = queue.shift();
          try {
            const found = await pool.query(
              `select ${REFUND_COLUMNS} from public.zp_charge_refunds where id = $1`,
              [row.id]);
            if (!found.rowCount) continue;
            const refund = found.rows[0];
            const productRow = await pool.query(
              "select id, code from public.zp_products where id = $1",
              [refund.product_id]);
            const product = { id: refund.product_id,
              code: productRow.rows[0]?.code ?? null,
              environment: refund.environment };
            const charge = await findCharge(pool, product, refund.charge_id);
            if (!charge) continue;
            await executeRefund(pool, product, charge, refund, log, { leaseOwner });
          } catch (error) {
            log?.warn({ refundId: row.id, code: error.code ?? "unknown" },
              "Refund retry failed; lease expiry will reschedule");
            await pool.query(
              `update public.zp_charge_refunds
                  set lease_owner = null, lease_expires_at = null,
                      next_attempt_at = now() + interval '1 minute',
                      last_error_code = $2, updated_at = now()
                where id = $1 and status = 'processing' and manual_queue_at is null`,
              [row.id, String(error.code ?? "refund_retry_error").slice(0, 100)])
              .catch(() => {});
          }
        }
      };
      await Promise.all(Array.from(
        { length: Math.min(concurrency, claimed.length) }, runOne));
    } catch (error) {
      log?.error({ err: error }, "Refund retry worker failed");
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  void tick();
  return () => clearInterval(timer);
}

/**
 * Evento do provedor sobre um reembolso (webhook refund.*): cria o
 * registro retido se o estorno nasceu fora do Pay, ou finaliza o
 * existente. Devolução parcial não estorna a cobrança inteira.
 */
export async function recordProviderRefund(pool, product, charge, outcome, log) {
  const amountMinor = Number(charge.amount_minor);
  if (outcome.status === "refunded" &&
      outcome.refundedMinor != null && outcome.refundedMinor > 0 &&
      outcome.refundedMinor < amountMinor)
    outcome = { ...outcome, status: "processing", code: "refund_partial_processing",
      message: "Parte do valor foi devolvida pelo provedor; o restante do estorno segue em andamento e o saldo continua retido." };
  let refund = await latestRefund(pool, charge.id);
  const reopen = !refund || (refund.status === "failed" &&
    refund.next_attempt_at == null && outcome.status !== "failed");
  if (reopen) {
    if (charge.status !== "paid" && outcome.status !== "refunded")
      return { charge, refund };
    const providerRefundId = outcome.providerRefundIds?.[0] ?? null;
    const client = await pool.connect();
    try {
      await client.query("begin");
      const locked = await client.query(
        `select ${CHARGE_COLUMNS} from public.zp_charges where id = $1 for update`,
        [charge.id]);
      charge = locked.rows[0];
      refund = await latestRefund(client, charge.id);
      if (!refund || (refund.status === "failed" &&
          refund.next_attempt_at == null && outcome.status !== "failed")) {
        const refundId = randomUUID();
        const inserted = await client.query(
          `insert into public.zp_charge_refunds
             (id, charge_id, product_id, environment, idempotency_key, request_hash,
              amount_minor, currency, reason, status, provider_code,
              provider_refund_ids, provider_refund_details, provider_status,
              provider_idempotency_key, next_attempt_at, retry_deadline_at)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'processing',$10,$11::jsonb,$12::jsonb,$13,$14,
                   now(), now() + ($15 || ' milliseconds')::interval)
           on conflict do nothing
           returning ${REFUND_COLUMNS}`,
          [refundId, charge.id, product.id, charge.environment,
           providerRefundId ? `provider-refund:${providerRefundId}` : `provider-refund:${charge.id}`,
           refundRequestHash({ chargeId: charge.id, amountMinor, reason: "provider" }),
           amountMinor, charge.currency,
           "Estorno iniciado no provedor de pagamento",
           charge.provider_code,
           JSON.stringify(outcome.providerRefundIds ?? []),
           JSON.stringify(outcome.providerRefundDetails ?? []),
           outcome.providerStatus ?? null, `refund:${refundId}`,
           String(REFUND_RETRY_WINDOW_MS)]);
        refund = inserted.rows[0] ?? await latestRefund(client, charge.id);
        if (inserted.rowCount && charge.status === "paid")
          await holdSplitForRefund(client, charge);
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  if (!refund) return { charge, refund: null };
  return finalizeRefund(pool, product, refund.id, outcome, log);
}

/** Corpo do estorno: cobrança (compatível) + refund com status real. */
function refundResponse(charge, refund) {
  const pub = publicRefund(refund);
  return {
    ...publicCharge(charge),
    refund: pub,
    refund_status: pub?.status ?? null,
    refund_pending: pub?.status === "processing",
    message: pub?.message ?? refundMessage(refund),
    ...(pub?.status === "failed"
      ? { error: { code: pub.failure_code ?? "refund_failed", message: pub.message } }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Realocação de split (migração 024): ajusta company/autonomous de
// zp_charge_split_entries atomicamente, taxa intacta, soma = total.
// Só pending/paid, KYC aprovado de quem recebe > 0, idempotente pela
// chave (auditoria em zp_charge_split_reallocations). Saldo pode
// ficar negativo se quem perdeu parte já sacou — é correção de
// divisão, não saque novo. Não move carteira na Z2PAY (o split do
// provedor é o da criação); o saque segue limitado também pelo
// saldo sacável do recebedor no provedor. Ver reallocate-core.js.
// ---------------------------------------------------------------------------

const REALLOCATION_COLUMNS = `id, charge_id, product_id, environment,
  idempotency_key, request_hash, total_amount_minor::text,
  fee_amount_minor::text, previous_split, new_split, created_at`;

/**
 * Resolve quem recebe > 0 dentro do produto, com a prova de KYC
 * travada (for share) até o fim da transação: sync/webhook que
 * revogue a aprovação espera, nunca aprova/revoga no meio do ajuste.
 * participant_id e recipient_id precisam ser do mesmo recebedor.
 */
async function resolveReallocationRecipient(client, product, charge, type, side) {
  if (!side || side.amountMinor <= 0) return null;
  const label = type === "autonomous" ? "O profissional" : "A empresa";
  const participant = await client.query(
    `select p.id as participant_id, p.kyc_status::text as participant_kyc_status
       from public.zp_product_organization_links l
       join public.zp_participants p on p.id = l.participant_id
      where l.product_id = $1 and p.id = $2::uuid
      limit 1`,
    [product.id, side.participantId]);
  if (!participant.rowCount)
    throw new ChargeError(
      `${label} não foi encontrada(o) como recebedor deste produto. Nada foi alterado.`,
      404, "recipient_not_found");
  // Trava share na linha do vínculo (FOR SHARE não vai no lado
  // anulável de LEFT JOIN): a prova lida é a que vale no commit.
  const result = await client.query(
    `select external_recipient_id, provider_status, kyc_status::text as kyc_status,
            kyc_verified_at, kyc_verification_source, kyc_environment
       from public.zp_provider_recipients
      where participant_id = $1 and provider_code = 'z2pay'
      limit 1
      for share`,
    [side.participantId]);
  const row = result.rows[0] ?? {
    external_recipient_id: null, provider_status: null,
    kyc_status: participant.rows[0].participant_kyc_status,
    kyc_verified_at: null, kyc_verification_source: null, kyc_environment: null,
  };
  if (row.external_recipient_id !== side.recipientId)
    throw new ChargeError(
      `O recipient_id informado não é o recebedor ${type === "autonomous" ? "do profissional" : "da empresa"} ` +
      "deste participant_id. Nada foi alterado.",
      422, "recipient_mismatch");
  return {
    participantId: row.participant_id,
    externalRecipientId: row.external_recipient_id,
    kycApproved: isRecipientKycApproved({
      externalRecipientId: row.external_recipient_id,
      providerStatus: row.provider_status,
      kycStatus: row.kyc_status,
      kycVerifiedAt: row.kyc_verified_at ?? null,
      kycVerificationSource: row.kyc_verification_source ?? null,
      kycEnvironment: row.kyc_environment ?? null,
    }, charge.environment),
  };
}

/**
 * Aplica (ou devolve, no replay) a realocação numa transação só.
 * Ordem de travas (sem deadlock com os caminhos existentes):
 * cobrança -> estornos dela -> fatias -> prova de KYC (share) ->
 * advisory anti-saque de todos os afetados, ordenados. Saque/
 * reserva novos esperam a advisory e leem o saldo já realocado;
 * estorno/transição esperam a cobrança; finalize de estorno que
 * libera o hold espera a linha do estorno e só então mexe nas
 * fatias novas. Mesma chave + mesmo conteúdo = replay (mesmo se a
 * cobrança já mudou de status depois); outro conteúdo = 409.
 */
export async function reallocateSplit(pool, product, chargeRef, input) {
  let requestHash = null;
  const client = await pool.connect();
  try {
    await client.query("begin");
    const found = await findChargeByRef(client, product, chargeRef);
    if (!found || found.environment !== product.environment)
      throw new ChargeError("Cobrança não encontrada.", 404, "charge_not_found");
    const locked = await client.query(
      `select ${CHARGE_COLUMNS}, split, recipients
         from public.zp_charges where id = $1 for update`,
      [found.id]);
    const charge = locked.rows[0];
    requestHash = reallocateRequestHash({
      chargeId: charge.id, company: input.company, autonomous: input.autonomous,
    });
    const byKey = await client.query(
      `select ${REALLOCATION_COLUMNS}
         from public.zp_charge_split_reallocations
        where product_id = $1 and environment = $2 and idempotency_key = $3`,
      [product.id, charge.environment, input.idempotencyKey]);
    if (byKey.rowCount) {
      if (byKey.rows[0].request_hash !== requestHash)
        throw new ChargeError(
          "Esta chave de idempotência já foi usada com dados diferentes.",
          409, "idempotency_conflict");
      await client.query("commit");
      return { charge, audit: byKey.rows[0], replayed: true };
    }
    // Serializa com o finalize do estorno (que trava a linha dele
    // antes de liberar/reverter as fatias).
    await client.query(
      `select id from public.zp_charge_refunds
        where charge_id = $1 order by id for update`,
      [charge.id]);
    const entries = await client.query(
      `select id, beneficiary_type, amount_minor::text, participant_id,
              external_recipient_id, status, paid_at
         from public.zp_charge_split_entries
        where charge_id = $1
        order by beneficiary_type
        for update`,
      [charge.id]);
    const recipients = {
      company: await resolveReallocationRecipient(
        client, product, charge, "company", input.company),
      autonomous: await resolveReallocationRecipient(
        client, product, charge, "autonomous", input.autonomous),
    };
    const plan = planSplitReallocation({
      charge, entries: entries.rows, input, recipients,
    });
    // Mesma trava do saque/reserva/hold de estorno, de todos os
    // afetados e em ordem estável: nenhum saque lê saldo no meio
    // do ajuste nem saca pela divisão antiga depois dele.
    for (const participantId of plan.lockParticipantIds)
      await client.query("select pg_advisory_xact_lock(hashtext($1))",
        [`withdrawal:${participantId}:${charge.environment}`]);

    for (const type of plan.deletes)
      await client.query(
        `delete from public.zp_charge_split_entries
          where charge_id = $1 and beneficiary_type = $2`,
        [charge.id, type]);
    for (const upsert of plan.upserts)
      await client.query(
        `insert into public.zp_charge_split_entries
           (charge_id, beneficiary_type, amount_minor, pix_key, account_id,
            participant_id, external_recipient_id, status, paid_at)
         values ($1,$2,$3,null,$4,$5,$4,$6,
                 case when $6 in ('paid','refund_pending')
                      then coalesce($7::timestamptz, now()) else null end)
         on conflict (charge_id, beneficiary_type) do update
           set amount_minor = excluded.amount_minor,
               pix_key = null,
               account_id = excluded.account_id,
               participant_id = excluded.participant_id,
               external_recipient_id = excluded.external_recipient_id,
               status = excluded.status,
               paid_at = case when excluded.status in ('paid','refund_pending')
                              then coalesce(zp_charge_split_entries.paid_at,
                                            excluded.paid_at)
                              else null end,
               reversed_at = null,
               updated_at = now()`,
        [charge.id, upsert.beneficiaryType, upsert.amount_minor,
         upsert.recipient_id, upsert.participant_id, plan.entryStatus,
         charge.paid_at ?? null]);
    // A linha da cobrança acompanha a divisão nova (taxa intacta);
    // chave PIX antiga sai para não apontar repasse p/ destino velho.
    const splitJson = {
      ...(charge.split ?? {}),
      company: plan.next.company.amount_minor,
      autonomous: plan.next.autonomous?.amount_minor ?? 0,
      zailom_fee: plan.feeMinor,
      autonomous_share_pct: plan.next.company.amount_minor +
          (plan.next.autonomous?.amount_minor ?? 0) > 0
        ? Math.round((plan.next.autonomous?.amount_minor ?? 0) /
            (plan.next.company.amount_minor +
             (plan.next.autonomous?.amount_minor ?? 0)) * 10000) / 100
        : 0,
    };
    const recipientsJson = {
      ...(charge.recipients ?? {}),
      company_account_id: plan.next.company.recipient_id,
      company_participant_id: plan.next.company.participant_id,
      company_recipient_id: plan.next.company.recipient_id,
      company_pix_key: null,
      autonomous_account_id: plan.next.autonomous?.recipient_id ?? null,
      autonomous_participant_id: plan.next.autonomous?.participant_id ?? null,
      autonomous_recipient_id: plan.next.autonomous?.recipient_id ?? null,
      autonomous_pix_key: null,
    };
    await client.query(
      `update public.zp_charges
          set split = $2::jsonb, recipients = $3::jsonb, updated_at = now()
        where id = $1`,
      [charge.id, JSON.stringify(splitJson), JSON.stringify(recipientsJson)]);
    const audit = await client.query(
      `insert into public.zp_charge_split_reallocations
         (charge_id, product_id, environment, idempotency_key, request_hash,
          total_amount_minor, fee_amount_minor,
          previous_company_amount_minor, previous_autonomous_amount_minor,
          new_company_amount_minor, new_autonomous_amount_minor,
          previous_split, new_split)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb)
       returning ${REALLOCATION_COLUMNS}`,
      [charge.id, product.id, charge.environment, input.idempotencyKey,
       requestHash, Number(charge.amount_minor), plan.feeMinor,
       plan.previous.company.amount_minor,
       plan.previous.autonomous?.amount_minor ?? 0,
       plan.next.company.amount_minor,
       plan.next.autonomous?.amount_minor ?? 0,
       JSON.stringify(plan.previous), JSON.stringify(plan.next)]);
    await client.query("commit");
    return { charge, audit: audit.rows[0], replayed: false };
  } catch (error) {
    await client.query("rollback").catch(() => {});
    // Corrida com a mesma chave em outra cobrança: replay/conflito,
    // nunca erro cru de constraint para o Booking.
    if (error.code === "23505" && requestHash) {
      const winner = await pool.query(
        `select ${REALLOCATION_COLUMNS}
           from public.zp_charge_split_reallocations
          where product_id = $1 and environment = $2 and idempotency_key = $3`,
        [product.id, product.environment, input.idempotencyKey]);
      if (winner.rowCount) {
        if (winner.rows[0].request_hash !== requestHash)
          throw new ChargeError(
            "Esta chave de idempotência já foi usada com dados diferentes.",
            409, "idempotency_conflict");
        const charge = await findCharge(pool, product, winner.rows[0].charge_id);
        return { charge, audit: winner.rows[0], replayed: true };
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function registerChargeRoutes(app, pool) {
  app.post("/v1/charges", async (request, reply) => {
    const product = await authenticateProductApiKey(pool, request, reply, "payments:write", "contract");
    if (!product) return;
    try {
      const input = validateChargeInput(request.body ?? {});
      const headerKey = typeof request.headers["idempotency-key"] === "string"
        ? request.headers["idempotency-key"].trim() : "";
      const idempotencyKey = headerKey || input.externalReference;
      if (!/^[A-Za-z0-9_.:-]{8,200}$/.test(idempotencyKey))
        throw new ChargeError("Chave de idempotência inválida.", 400, "invalid_idempotency_key");
      const requestHash = chargeRequestHash(input);

      // Replay antes de tocar o provedor: repetir devolve a mesma cobrança.
      const existing = await pool.query(
        `select ${CHARGE_COLUMNS} from public.zp_charges
          where product_id=$1 and environment=$2 and (idempotency_key=$3 or external_reference=$4)
          limit 1`,
        [product.id, product.environment, idempotencyKey, input.externalReference]);
      if (existing.rowCount) {
        if (idempotencyDecision(existing.rows[0].request_hash, requestHash) === "conflict")
          throw new ChargeError(
            "Esta referência já foi usada com dados diferentes.", 409, "idempotency_conflict");
        return reply.code(200).send(publicCharge(existing.rows[0]));
      }

      const provider = getChargeProvider();
      provider.assertUsable(product); // indisponível = nada é criado nem retido

      const recipients = await resolveChargeRecipients(pool, product, input, provider.code);
      // Cartão salvo/token: dono validado e cust_ garantido ANTES de
      // gastar o tok_ de uso único. Token sem save não manda
      // customerId (única forma de não salvar na Z2PAY).
      let paymentCustomer = null;
      let priorCardIds = null;
      if (input.card && provider.code === "z2pay") {
        if (input.card.card_id) {
          const owned = await validateSavedCardOwnership(
            pool, product, input.card.external_customer_id, input.card.card_id);
          paymentCustomer = owned.mapping;
        } else if (input.card.save) {
          paymentCustomer = await ensurePaymentCustomer(
            pool, product, input.card.external_customer_id, input.payer);
          // A Z2PAY materializa o crd_ antes da autorização: guardar
          // os que já existiam p/ desativar só o novo se recusar.
          priorCardIds = await listSavedCardIds(
            (args) => z2payRequest(args), paymentCustomer.provider_customer_id)
            .catch(() => null);
        }
      }
      const chargeId = randomUUID();
      const checkoutToken = randomBytes(24).toString("base64url");
      const created = await provider.createCharge({
        chargeId, input, checkoutToken, apiPublicUrl: apiPublicUrl(), recipients,
        paymentCustomer,
      });
      // Save recusado não salva: crd_ novo de cobrança recusada/falha
      // é desativado e não vira cartão salvo (pré-existente fica).
      if (created.savedCard && input.card?.save &&
          ["refused", "failed", "canceled", "cancelled"].includes(created.providerStatus)) {
        if (priorCardIds && paymentCustomer)
          await discardUnvalidatedCard(
            (args) => z2payRequest(args), paymentCustomer.provider_customer_id,
            created.savedCard.id, priorCardIds).catch(() => false);
        created.savedCard = null;
      }
      // crd_ materializado (save aprovado) ou usado (card_id): cache
      // mascarado do dono.
      if (created.savedCard && paymentCustomer)
        await recordSavedCard(pool, product, paymentCustomer, created.savedCard)
          .catch(() => {});

      const client = await pool.connect();
      try {
        await client.query("begin");
        const inserted = await client.query(
          `insert into public.zp_charges
             (id, product_id, environment, external_reference, idempotency_key, request_hash,
              amount_minor, currency, method, status, description, payer, recipients, split,
              return_url, metadata, provider_code, provider_charge_id, checkout_url,
              pix_qr_code, pix_payload, bank_slip_url, checkout_token_hash,
              provider_payment_id, provider_status,
              external_customer_id, provider_customer_id, saved_card_id, saved_card)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',$10,$11::jsonb,$12::jsonb,$13::jsonb,
                   $14,$15::jsonb,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28::jsonb)
           on conflict do nothing
           returning ${CHARGE_COLUMNS}`,
          [chargeId, product.id, product.environment, input.externalReference, idempotencyKey,
           requestHash, input.amountMinor, input.currency, input.method, input.description,
           JSON.stringify(input.payer), JSON.stringify(input.recipients),
           JSON.stringify({ ...input.splitMinor, autonomous_share_pct: input.autonomousSharePct }),
           input.returnUrl,
           JSON.stringify(created.splitAdjustmentMinor
             ? { ...input.metadata, provider_split_adjustment_minor: created.splitAdjustmentMinor }
             : input.metadata),
           provider.code,
           created.providerChargeId, created.checkoutUrl, created.pixQrCode,
           created.pixPayload, created.bankSlipUrl, sha(checkoutToken),
           created.providerPaymentId ?? null, created.providerStatus ?? null,
           input.card?.external_customer_id ?? null,
           paymentCustomer?.provider_customer_id ?? null,
           created.savedCard?.id ?? null,
           created.savedCard ? JSON.stringify(created.savedCard) : null]);
        if (!inserted.rowCount) {
          // Corrida com a mesma chave: devolve a cobrança que venceu.
          await client.query("rollback");
          const winner = await pool.query(
            `select ${CHARGE_COLUMNS} from public.zp_charges
              where product_id=$1 and environment=$2 and (idempotency_key=$3 or external_reference=$4)
              limit 1`,
            [product.id, product.environment, idempotencyKey, input.externalReference]);
          if (!winner.rowCount)
            throw new ChargeError("Não foi possível confirmar a cobrança. Tente novamente.", 409, "idempotency_conflict");
          if (idempotencyDecision(winner.rows[0].request_hash, requestHash) === "conflict")
            throw new ChargeError("Esta referência já foi usada com dados diferentes.", 409, "idempotency_conflict");
          return reply.code(200).send(publicCharge(winner.rows[0]));
        }
        const entries = created.splitEntries ?? splitEntries(input).map((entry) => ({
          ...entry,
          participantId: recipients[entry.beneficiaryType]?.participantId ?? null,
          recipientId: recipients[entry.beneficiaryType]?.externalRecipientId ?? null,
        }));
        for (const entry of entries)
          await client.query(
            `insert into public.zp_charge_split_entries
               (charge_id, beneficiary_type, amount_minor, pix_key, account_id,
                participant_id, external_recipient_id)
             values ($1,$2,$3,$4,$5,$6,$7)`,
            [chargeId, entry.beneficiaryType, entry.amountMinor,
             entry.pixKey ?? (entry.beneficiaryType === "company"
               ? input.recipients.company_pix_key
               : entry.beneficiaryType === "autonomous"
                 ? input.recipients.autonomous_pix_key : null),
             entry.accountId ?? entry.recipientId ?? null,
             entry.participantId ?? null, entry.recipientId ?? null]);
        await client.query(
          `insert into public.zp_charge_status_events (charge_id, to_status, source)
           values ($1,'pending','api')`, [chargeId]);
        await client.query("commit");
        // Desfecho já decidido na criação transiciona na hora (divisão
        // + webhook), sem esperar polling: cartão paid/refused e, no
        // sandbox Z2PAY com liquidação Pix/boleto "instant" (padrão),
        // Pix/boleto já nasce paid sem QR/payload. Pix/boleto em
        // waiting_payment (produção, ou sandbox manual/auto) segue
        // pending até webhook/polling confirmar.
        const immediate = {
          paid: "paid", refused: "failed", failed: "failed",
          canceled: "cancelled", cancelled: "cancelled",
        }[created.providerStatus];
        if (immediate && provider.code === "z2pay") {
          try {
            const result = await transitionCharge(
              pool, product, chargeId, immediate, "provider_webhook", request.log);
            return reply.code(201).send(publicCharge(result.charge));
          } catch { /* webhook/polling reconcilia */ }
        }
        return reply.code(201).send(publicCharge(inserted.rows[0]));
      } catch (error) {
        await client.query("rollback").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/v1/charges/:id", async (request, reply) => {
    const product = await authenticateProductApiKey(pool, request, reply, "payments:read", "contract");
    if (!product) return;
    try {
      let charge = await findChargeByRef(pool, product, request.params.id);
      if (!charge) throw new ChargeError("Cobrança não encontrada.", 404, "charge_not_found");
      // Polling reconcilia com a Z2PAY se o webhook atrasar.
      if (charge.provider_code === "z2pay" && charge.provider_charge_id &&
          ["pending", "paid"].includes(charge.status)) {
        try {
          const provider = getChargeProvider();
          const providerStatus = await provider.fetchChargeStatus(charge.provider_charge_id);
          const mapped = {
            paid: "paid", refunded: "refunded",
            chargeback: "charged_back", canceled: "cancelled",
            refused: "failed", failed: "failed",
          }[providerStatus];
          // partially_refunded não estorna a cobrança inteira: o
          // estorno segue processing até a soma cobrir o total.
          if (mapped && mapped !== charge.status) {
            const result = await transitionCharge(pool, product, charge.id, mapped, "provider_webhook", request.log);
            charge = result.charge;
          }
        } catch { /* webhook continua sendo a fonte; polling não falha */ }
      }
      let refund = await latestRefund(pool, charge.id);
      if (refund?.status === "processing") {
        const reconciled = await reconcileRefund(pool, product, charge, refund, request.log)
          .catch(() => ({ charge, refund }));
        charge = reconciled.charge; refund = reconciled.refund;
      }
      return {
        ...publicCharge(charge),
        refund: publicRefund(refund),
        refund_status: refund?.status ?? null,
        refund_pending: refund?.status === "processing",
      };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Estorno integral do cancelamento pago online. O id pode ser o
  // uuid da cobrança no Pay, o txn_/pay_ da Z2PAY ou a referência
  // externa; POST /v1/refunds aceita os mesmos IDs no corpo
  // (charge_id/payment_id/provider_charge_id/external_reference).
  // Idempotency-Key estável do cancelamento (header ou corpo):
  // repetir devolve a mesma tentativa sem duplicar no provedor.
  // Resposta: cobrança + refund {status: processing|refunded|failed,
  // message em português}; processing = HTTP 202, refunded = 200,
  // failed = 422 com error {code, message} e o refund no corpo.
  // Falha definitiva libera o saldo retido; tentar de novo pede
  // chave nova. Confirmado, a divisão reverte (pode negativar quem
  // já sacou) e o Booking recebe o webhook charge.refunded.
  const handleRefund = async (request, reply, pathRef) => {
    const product = await authenticateProductApiKey(pool, request, reply, "payments:write", "contract");
    if (!product) return;
    try {
      const input = validateRefundInput(
        request.body ?? {}, request.headers["idempotency-key"]);
      const bodyRefs = Object.values(input.refs).filter(Boolean);
      const refs = [...new Set([pathRef, ...bodyRefs].filter(Boolean))];
      if (!refs.length)
        throw new ChargeError(
          "Informe a cobrança a estornar (charge_id, payment_id ou external_reference).",
          400, "charge_reference_required");
      // IDs diferentes precisam apontar para a mesma cobrança.
      let charge = null;
      for (const ref of refs) {
        const found = await findChargeByRef(pool, product, ref);
        if (!found) throw new ChargeError("Cobrança não encontrada.", 404, "charge_not_found");
        if (charge && charge.id !== found.id)
          throw new ChargeError(
            "Os identificadores informados apontam para cobranças diferentes.",
            409, "charge_reference_conflict");
        charge = found;
      }
      const provider = getChargeProvider();
      if (charge.status === "paid") {
        const existing = await latestRefund(pool, charge.id);
        const byKey = input.idempotencyKey ? await pool.query(
          `select 1 from public.zp_charge_refunds
            where product_id = $1 and environment = $2 and idempotency_key = $3`,
          [product.id, product.environment, input.idempotencyKey]) : null;
        const obligationOpen = (existing &&
          (existing.status === "processing" ||
           (existing.status === "failed" && existing.next_attempt_at != null))) ||
          Boolean(byKey?.rowCount);
        if (!obligationOpen) {
          if (provider.code !== charge.provider_code)
            throw new ChargeError(
              "Estorno indisponível no momento. Tente novamente mais tarde.",
              503, "charge_provider_not_ready");
          provider.assertUsable(product);
        }
      }
      const claimed = await claimRefund(pool, product, charge.id, input);
      const done = claimed.refund.status === "processing"
        ? await executeRefund(pool, product, claimed.charge, claimed.refund, request.log)
        : claimed;
      const body = refundResponse(done.charge, done.refund);
      const httpStatus = done.refund.status === "processing" ? 202
        : done.refund.status === "failed" ? 422 : 200;
      return reply.code(httpStatus).send(body);
    } catch (error) {
      return sendError(reply, error);
    }
  };
  app.post("/v1/charges/:id/refund", (request, reply) =>
    handleRefund(request, reply, request.params.id));
  app.post("/v1/refunds", (request, reply) => handleRefund(request, reply, null));

  // Consulta do estorno (polling do cancelamento): reconcilia com o
  // provedor quando há rfd_ conhecido; webhook refund.* também
  // finaliza. HTTP 200 com refund.status processing|refunded|failed.
  const handleGetRefund = async (request, reply, chargeRef, refundRef) => {
    const product = await authenticateProductApiKey(pool, request, reply, "payments:read", "contract");
    if (!product) return;
    try {
      let charge = null, refund = null;
      if (refundRef) {
        const found = uuidRe.test(refundRef)
          ? await pool.query(
              `select ${REFUND_COLUMNS} from public.zp_charge_refunds
                where id = $1 and product_id = $2`, [refundRef, product.id])
          : await pool.query(
              `select ${REFUND_COLUMNS} from public.zp_charge_refunds
                where product_id = $1 and provider_refund_ids @> $2::jsonb
                order by created_at desc limit 1`,
              [product.id, JSON.stringify([refundRef])]);
        refund = found.rows[0] ?? null;
        if (refund) charge = await findCharge(pool, product, refund.charge_id);
      } else {
        charge = await findChargeByRef(pool, product, chargeRef);
        if (charge) refund = await latestRefund(pool, charge.id);
      }
      if (!charge || !refund)
        throw new ChargeError(
          "Nenhum estorno encontrado para esta cobrança.", 404, "refund_not_found");
      const done = await reconcileRefund(pool, product, charge, refund, request.log)
        .catch(() => ({ charge, refund }));
      return refundResponse(done.charge, done.refund);
    } catch (error) {
      return sendError(reply, error);
    }
  };
  app.get("/v1/charges/:id/refund", (request, reply) =>
    handleGetRefund(request, reply, request.params.id, null));
  app.get("/v1/refunds/:id", (request, reply) =>
    handleGetRefund(request, reply, null, request.params.id));

  // Realocação de split: corrige empresa/profissional e valores de
  // cobrança pending/paid sem tocar a taxa. Corpo
  // {idempotency_key, company:{participant_id,recipient_id,amount},
  // autonomous:{...}|null}, amount em reais, soma com a taxa atual
  // = total. Replay mesma chave/conteúdo devolve a mesma auditoria
  // (replayed:true); conteúdo diferente é 409. HTTP 200 sempre que
  // aplicada ou replay; saldo de quem já sacou pode ficar negativo.
  app.post("/v1/charges/:id/reallocate-split", async (request, reply) => {
    const product = await authenticateProductApiKey(pool, request, reply, "payments:write", "contract");
    if (!product) return;
    try {
      const input = validateReallocateInput(
        request.body ?? {}, request.headers["idempotency-key"]);
      const done = await reallocateSplit(pool, product, request.params.id, input);
      return reply.code(200).send(
        reallocateResponse(done.charge, done.audit, done.replayed));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Sandbox ponta a ponta sem dinheiro real: simula o desfecho que, no
  // provedor real, viria do webhook dele. Só cobrança sandbox + chave test.
  app.post("/v1/charges/:id/simulate", async (request, reply) => {
    const product = await authenticateProductApiKey(pool, request, reply, "payments:write", "contract");
    if (!product) return;
    try {
      if (!uuidRe.test(request.params.id))
        throw new ChargeError("Cobrança não encontrada.", 404, "charge_not_found");
      const charge = await findCharge(pool, product, request.params.id);
      if (!charge) throw new ChargeError("Cobrança não encontrada.", 404, "charge_not_found");
      if (charge.provider_code !== "sandbox" || product.environment === "production")
        throw new ChargeError("Simulação disponível apenas no sandbox.", 403, "sandbox_only");
      const status = String(request.body?.status ?? "");
      if (!["paid", "refunded", "cancelled", "failed"].includes(status))
        throw new ChargeError("Status de simulação inválido.", 400, "invalid_status");
      const result = await transitionCharge(pool, product, charge.id, status, "sandbox", request.log);
      return { ...publicCharge(result.charge), simulated: true, webhook: result.webhook };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Checkout sandbox (cartão/boleto/PIX): página fictícia com botão de
  // simular pagamento. Token por cobrança; nunca confirma cobrança real.
  const checkoutCharge = async (request) => {
    if (!uuidRe.test(request.params.id)) return null;
    const token = typeof request.query?.token === "string" ? request.query.token : "";
    if (!token) return null;
    const found = await pool.query(
      `select c.id, c.product_id, c.environment, c.external_reference,
              c.amount_minor::text, c.currency, c.method, c.status, c.provider_code,
              c.checkout_token_hash, c.pix_payload, c.paid_at, c.created_at,
              p.code as product_code
         from public.zp_charges c
         join public.zp_products p on p.id=c.product_id where c.id=$1`,
      [request.params.id]);
    if (!found.rowCount) return null;
    const charge = found.rows[0];
    const expected = Buffer.from(charge.checkout_token_hash ?? "", "hex");
    const received = Buffer.from(sha(token), "hex");
    if (charge.provider_code !== "sandbox" || expected.length !== received.length ||
        !timingSafeEqual(expected, received)) return null;
    return charge;
  };

  app.get("/v1/charges/:id/checkout", async (request, reply) => {
    const charge = await checkoutCharge(request);
    if (!charge) return reply.code(404).type("text/html; charset=utf-8")
      .send("<!doctype html><html lang=\"pt-BR\"><body><h1>Cobrança não encontrada</h1></body></html>");
    const amount = (Number(charge.amount_minor) / 100).toFixed(2).replace(".", ",");
    const token = encodeURIComponent(request.query.token);
    return reply.type("text/html; charset=utf-8").send(`<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><title>Zailom Pay — sandbox</title></head>
<body><h1>Pagamento sandbox</h1>
<p>Ambiente de testes: nenhum dinheiro real é movimentado.</p>
<p>Valor: R$ ${amount} · Método: ${charge.method} · Status: ${charge.status}</p>
${charge.pix_payload ? `<p>PIX copia e cola (fictício): <code>${charge.pix_payload}</code></p>` : ""}
${charge.status === "pending"
  ? `<form method="post" action="/v1/charges/${charge.id}/checkout/pay?token=${token}">
       <button type="submit">Simular pagamento aprovado</button></form>`
  : "<p>Esta cobrança já foi encerrada.</p>"}
</body></html>`);
  });

  app.post("/v1/charges/:id/checkout/pay", async (request, reply) => {
    const charge = await checkoutCharge(request);
    if (!charge) return reply.code(404).send({ error: { code: "charge_not_found", message: "Cobrança não encontrada." } });
    const product = { id: charge.product_id, code: charge.product_code, environment: charge.environment };
    try {
      const result = await transitionCharge(pool, product, charge.id, "paid", "sandbox", request.log);
      return reply.type("text/html; charset=utf-8").send(`<!doctype html>
<html lang="pt-BR"><body><h1>Pagamento sandbox aprovado</h1>
<p>Status: ${result.charge.status}. Você já pode fechar esta página.</p></body></html>`);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Visão administrativa (sessão do painel): cobranças + divisão + webhook.
  app.get("/api/v1/admin/charges", async (request, reply) => {
    const user = await getCurrentUser(pool, request);
    if (!user) return reply.code(401).send({ error: "Autenticação necessária." });
    if (!["superadmin", "admin"].includes(user.role))
      return reply.code(403).send({ error: "Permissão insuficiente." });
    const limit = Math.min(100, Math.max(1, Number.parseInt(request.query?.limit ?? "50", 10) || 50));
    const result = await pool.query(
      `select c.id, p.code as product_code, c.environment, c.external_reference,
              c.amount_minor::text, c.currency, c.method, c.status, c.provider_code,
              c.paid_at, c.refunded_at, c.created_at,
              coalesce(jsonb_agg(jsonb_build_object(
                'beneficiary_type', s.beneficiary_type,
                'amount_minor', s.amount_minor::text, 'status', s.status)
                order by s.beneficiary_type) filter (where s.id is not null), '[]'::jsonb) as split
         from public.zp_charges c
         join public.zp_products p on p.id=c.product_id
         left join public.zp_charge_split_entries s on s.charge_id=c.id
        group by c.id, p.code
        order by c.created_at desc limit $1`, [limit]);
    return { charges: result.rows };
  });
}
