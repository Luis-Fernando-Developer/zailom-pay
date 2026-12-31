// Zailom Pay — webhook de entrada da Z2PAY (docs.z2pay.com/pt-BR/webhooks).
// Envelope {id: whd_..., type, data, occurredAt, companyId}; assinatura
// X-Webhook-Signature = hex(HMAC-SHA256(secret, corpo cru)).
// Inbox idempotente (zp_provider_events) + mapeamento para:
// - transaction.*/payment.*/chargeback.lost -> transição de
//   zp_charges + fatias da divisão + webhook p/ Booking;
// - refund.* -> registro de estorno (zp_charge_refunds): processing
//   retém só a parte em estorno, refunded confirma a reversão
//   proporcional (parcial mantém a cobrança paid com o retido e
//   avisa o Booking com charge.partially_refunded; integral fecha
//   refunded), failed/refused é prova terminal daquele rfd_ mas o
//   Pay retenta o restante até 3x (retenção mantida) antes de
//   declarar failed e liberar a parte retida;
// - recipient.* -> KYC/contrato do recebedor (approved = active);
// - withdrawal.* -> status do saque auditável.
// Evento duplicado é reprocessado de forma idempotente (recupera
// queda entre gravar na inbox e processar); worker retenta os
// eventos não processados.
import { createHmac, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { mapZ2PayWebhookEvent, z2payProofEnvironment } from "./z2pay-core.js";
import { recordProviderRefund, transitionCharge } from "./charges.js";

function verifySignature(rawBody, signature, secret) {
  if (typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature) || !secret) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const received = Buffer.from(signature, "hex");
  return expected.length === received.length && timingSafeEqual(expected, received);
}

export async function processZ2PayEvent(pool, event, log) {
  const action = mapZ2PayWebhookEvent(event);
  // Transação de validação de cartão (R$ 1,23 + estorno) não é
  // cobrança do Booking: processada/ignorada, sem retry eterno.
  if (action.kind === "charge" &&
      (event.data?.additionalInfo?.purpose === "card_validation" ||
       String(event.data?.referenceCode ?? "").startsWith("card-validation-")))
    return { processed: true, changed: false, reason: "validação de cartão" };
  if (action.kind === "refund") {
    const found = await pool.query(
      `select c.id, c.amount_minor::text, c.status, c.environment, c.currency,
              c.provider_code, p.id as product_id, p.code as product_code
         from public.zp_charges c
         join public.zp_products p on p.id = c.product_id
        where c.provider_code = 'z2pay' and c.provider_charge_id = $1`,
      [action.providerChargeId]);
    if (!found.rowCount) return { processed: false, reason: "cobrança não encontrada" };
    const charge = found.rows[0];
    const product = { id: charge.product_id, code: charge.product_code, environment: charge.environment };
    const outcome = {
      status: action.refundStatus,
      retryable: true,
      providerRefundIds: action.providerRefundId ? [action.providerRefundId] : [],
      providerRefundDetails: action.providerRefundId ? [{
        id: action.providerRefundId, status: action.providerStatus,
        amount_minor: action.amountMinor ?? null,
      }] : [],
      providerStatus: action.providerStatus,
      refundedMinor: action.refundStatus === "refunded" ? action.amountMinor : 0,
      code: action.refundStatus === "failed" ? "refund_refused"
        : action.providerStatus === "awaiting_bank_details"
          ? "refund_awaiting_bank_details" : "refund_processing",
      message: action.refundStatus === "failed"
        ? "O estorno foi recusado pelo provedor de pagamento. Nada foi devolvido ao cliente nesta tentativa; o saldo segue retido e o restante será tentado novamente automaticamente."
        : action.providerStatus === "awaiting_bank_details"
          ? "Estorno em andamento: aguardando os dados bancários do cliente para devolver o valor do boleto. O saldo segue retido."
          : "Estorno em processamento no provedor. O saldo segue retido até a confirmação.",
    };
    const result = await recordProviderRefund(pool, product, charge, outcome, log);
    return { processed: true, changed: Boolean(result.refund) };
  }
  if (action.kind === "charge") {
    const found = await pool.query(
      `select c.id, c.amount_minor::text, c.status, p.id as product_id, p.code as product_code
         from public.zp_charges c
         join public.zp_products p on p.id = c.product_id
        where c.provider_code = 'z2pay' and c.provider_charge_id = $1`,
      [action.providerChargeId]);
    if (!found.rowCount) return { processed: false, reason: "cobrança não encontrada" };
    const charge = found.rows[0];
    if (action.toStatus === "paid" && action.amountMinor != null &&
        action.amountMinor !== Number(charge.amount_minor))
      return { processed: false, reason: "valor divergente do evento" };
    // payment.refunded parcial não reverte a divisão inteira: quem
    // confirma a parte devolvida é refund.refunded do rfd_ (com o
    // valor), e quem fecha o integral é ele cobrindo o total ou
    // transaction.refunded (ou a resposta síncrona do pedido).
    if (action.toStatus === "refunded" && action.amountMinor != null &&
        action.amountMinor > 0 &&
        action.amountMinor < Number(charge.amount_minor) &&
        event.type === "payment.refunded")
      return { processed: true, changed: false, reason: "estorno parcial do pagamento" };
    await pool.query(
      "update public.zp_charges set provider_status = $2, updated_at = now() where id = $1",
      [charge.id, event.type]);
    const product = { id: charge.product_id, code: charge.product_code };
    try {
      const result = await transitionCharge(pool, product, charge.id, action.toStatus, "provider_webhook", log);
      return { processed: true, changed: result.changed };
    } catch (error) {
      if (error.code === "invalid_transition")
        return { processed: true, changed: false, reason: error.message };
      throw error;
    }
  }
  if (action.kind === "recipient") {
    // Aprovação só com prova no payload (active + análise encerrada)
    // e ambiente Z2PAY coerente; sem prova, "approved" nunca grava.
    const environment = z2payProofEnvironment(process.env);
    const proven = action.kycProof === true && environment !== null;
    const kycStatus = action.kycStatus === "approved" && !proven
      ? "under_review" : action.kycStatus ?? null;
    const updated = await pool.query(
      `update public.zp_provider_recipients
          set provider_status = coalesce($2::text, provider_status),
              onboarding_status = coalesce($3::text, onboarding_status),
              kyc_status = coalesce($3::public.zp_kyc_status, kyc_status),
              kyc_verified_at = case when $5::boolean then now()
                                     when $3::text is not null then null
                                     else kyc_verified_at end,
              kyc_verification_source = case when $5::boolean then 'z2pay_webhook'
                                             when $3::text is not null then null
                                             else kyc_verification_source end,
              kyc_environment = case when $5::boolean then $6::text
                                     when $3::text is not null then null
                                     else kyc_environment end,
              recipient_data_locked_at = coalesce(recipient_data_locked_at, now()),
              contract_signature_required = coalesce($4::boolean, contract_signature_required),
              last_synced_at = now(), updated_at = now()
        where provider_code = 'z2pay' and external_recipient_id = $1::text
        returning participant_id`,
      [action.externalRecipientId, action.providerStatus ?? null,
       kycStatus, action.contractSignatureRequired ?? null,
       proven, environment]);
    if (updated.rowCount && kycStatus)
      await pool.query(
        "update public.zp_participants set kyc_status = $2::public.zp_kyc_status, updated_at = now() where id = any($1::uuid[])",
        [updated.rows.map(row=>row.participant_id), kycStatus]);
    return { processed: true, changed: updated.rowCount > 0 };
  }
  if (action.kind === "withdrawal") {
    const updated = await pool.query(
      `update public.zp_payout_requests
          set status = $2::public.zp_payout_status,
              paid_at = case when $2::text = 'paid' then coalesce(paid_at, now()) else paid_at end,
              failure_code = case when $2 = 'failed' then coalesce(failure_code, $3) else failure_code end,
              processed_at = now(), updated_at = now()
        where provider_code = 'z2pay' and external_payout_id = $1
          and status::text not in ('paid', 'failed', 'cancelled')`,
      [action.providerWithdrawalId, action.toStatus, event.type]);
    return { processed: true, changed: updated.rowCount > 0 };
  }
  return { processed: true, changed: false, reason: action.reason };
}

export async function registerZ2PayWebhookRoutes(app, pool) {
  app.post("/api/v1/webhooks/z2pay", {
    bodyLimit: 1024 * 1024,
    preParsing: async (request, _reply, payload) => {
      const chunks = [];
      for await (const chunk of payload) chunks.push(Buffer.from(chunk));
      const rawBody = Buffer.concat(chunks);
      request.z2payRawBody = rawBody;
      return Readable.from([rawBody]);
    },
  }, async (request, reply) => {
    const secret = process.env.Z2PAY_WEBHOOK_SECRET;
    if (!secret) return reply.code(503).send({ error: "Webhook Z2PAY ainda não configurado." });
    const rawBody = request.z2payRawBody;
    const signature = request.headers["x-webhook-signature"];
    if (!rawBody || !verifySignature(rawBody, signature, secret))
      return reply.code(401).send({ error: "Assinatura do webhook inválida." });

    const event = request.body;
    if (!event || typeof event !== "object" || typeof event.id !== "string" ||
        !event.id.startsWith("whd_") || typeof event.type !== "string" ||
        !event.data || typeof event.data !== "object")
      return reply.code(400).send({ error: "Envelope de evento Z2PAY inválido." });

    try {
      const saved = await pool.query(
        `insert into public.zp_provider_events (provider_code, external_event_id, event_type, payload)
         values ('z2pay', $1, $2, $3::jsonb)
         on conflict (provider_code, external_event_id) do nothing
         returning id`,
        [event.id, event.type, JSON.stringify(event)]);
      const duplicate = saved.rowCount === 0;
      let result = { processed: false };
      try {
        result = await processZ2PayEvent(pool, event, request.log);
        await pool.query(
          `update public.zp_provider_events
              set processed_at = case when $2 then now() else processed_at end,
                  processing_error = $3
            where provider_code = 'z2pay' and external_event_id = $1`,
          [event.id, result.processed, result.processed ? null : (result.reason ?? "não processado")]);
      } catch (error) {
        request.log.error({ err: error, eventId: event.id, eventType: event.type },
          "Z2PAY webhook processing failed; worker will retry");
        await pool.query(
          "update public.zp_provider_events set processing_error = $2 where provider_code = 'z2pay' and external_event_id = $1",
          [event.id, String(error.code ?? error.name ?? "erro").slice(0, 200)]).catch(() => {});
      }
      return reply.code(200).send({ received: true, duplicate, processed: result.processed });
    } catch (error) {
      request.log.error({ err: error, eventId: event.id, eventType: event.type },
        "Failed to persist Z2PAY webhook");
      return reply.code(500).send({ error: "Não foi possível registrar o evento. A Z2PAY poderá reenviar." });
    }
  });
}

export function startZ2PayEventWorker(pool, log) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const due = await pool.query(
        `select id, payload from public.zp_provider_events
          where provider_code = 'z2pay' and processed_at is null
          order by received_at limit 20`);
      for (const row of due.rows) {
        try {
          const result = await processZ2PayEvent(pool, row.payload, log);
          await pool.query(
            `update public.zp_provider_events
                set processed_at = case when $2 then now() else processed_at end,
                    processing_error = $3
              where id = $1`,
            [row.id, result.processed, result.processed ? null : (result.reason ?? "não processado")]);
        } catch (error) {
          log?.warn({ eventRowId: row.id, code: error.code ?? "unknown" },
            "Z2PAY event retry failed");
        }
      }
    } catch (error) {
      log?.error({ err: error }, "Z2PAY event worker failed");
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, 60_000);
  timer.unref?.();
  return () => clearInterval(timer);
}
