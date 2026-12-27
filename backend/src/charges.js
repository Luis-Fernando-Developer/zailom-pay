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
      if (!uuidRe.test(request.params.id))
        throw new ChargeError("Cobrança não encontrada.", 404, "charge_not_found");
      let charge = await findCharge(pool, product, request.params.id);
      if (!charge) throw new ChargeError("Cobrança não encontrada.", 404, "charge_not_found");
      // Polling reconcilia com a Z2PAY se o webhook atrasar.
      if (charge.provider_code === "z2pay" && charge.provider_charge_id &&
          ["pending", "paid"].includes(charge.status)) {
        try {
          const provider = getChargeProvider();
          const providerStatus = await provider.fetchChargeStatus(charge.provider_charge_id);
          const mapped = {
            paid: "paid", refunded: "refunded", partially_refunded: "refunded",
            chargeback: "charged_back", canceled: "cancelled",
            refused: "failed", failed: "failed",
          }[providerStatus];
          if (mapped && mapped !== charge.status) {
            const result = await transitionCharge(pool, product, charge.id, mapped, "provider_webhook", request.log);
            charge = result.charge;
          }
        } catch { /* webhook continua sendo a fonte; polling não falha */ }
      }
      return publicCharge(charge);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Estorno: devolve pelo provedor e reverte a divisão; o Booking é
  // avisado pelo webhook charge.refunded. Repetir é idempotente.
  app.post("/v1/charges/:id/refund", async (request, reply) => {
    const product = await authenticateProductApiKey(pool, request, reply, "payments:write", "contract");
    if (!product) return;
    try {
      if (!uuidRe.test(request.params.id))
        throw new ChargeError("Cobrança não encontrada.", 404, "charge_not_found");
      const charge = await findCharge(pool, product, request.params.id);
      if (!charge) throw new ChargeError("Cobrança não encontrada.", 404, "charge_not_found");
      if (charge.status === "refunded") return publicCharge(charge);
      if (charge.status !== "paid")
        throw new ChargeError("Só é possível estornar uma cobrança paga.", 409, "invalid_transition");
      const provider = getChargeProvider();
      if (provider.code !== charge.provider_code)
        throw new ChargeError(
          "Estorno indisponível no momento. Tente novamente mais tarde.", 503, "charge_provider_not_ready");
      const refund = await provider.refundCharge({
        charge,
        reason: typeof request.body?.reason === "string" ? request.body.reason.slice(0, 500) : undefined,
      });
      if (refund.pending)
        return { ...publicCharge(charge), refund_pending: true };
      const result = await transitionCharge(pool, product, charge.id, "refunded", "api", request.log);
      return { ...publicCharge(result.charge), webhook: result.webhook };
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
