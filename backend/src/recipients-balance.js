// Zailom Pay — saldo e saque por recebedor (contrato com o Booking).
//
// Saldo interno = divisões pagas do participante (zp_charge_split_entries
// status paid) menos saques vivos; estorno reverte a divisão e pode
// deixar o saldo negativo. No provider z2pay, o teto do saque também
// respeita o withdrawableBalance da carteira na Z2PAY
// (GET /wallets/owner/:ownerId/balance — liquidação pode segurar parte).
//
// Saque: POST /api/v1/recipients/:participantId/withdrawals
// { amount (reais), pix_key, pix_key_type? } + Idempotency-Key.
// Travas: KYC aprovado, saldo, chave PIX do mesmo titular (cadastrada
// no recebedor). Provider sandbox marca pago simulado (só chave test);
// provider z2pay chama POST /withdrawals {recipientId, amount,
// currency:"BRL"} — o destino é a conta bancária validada do
// recebedor na Z2PAY (a documentação não tem saque para chave PIX
// avulsa); status final chega por webhook withdrawal.*.
import { createHash } from "node:crypto";
import { authenticateProductApiKey } from "./integrations.js";
import { ChargeError, fromMinor, toMinor } from "./charges-core.js";
import {
  assertWithdrawalAllowed, computeRecipientBalance, mapRecipientStatus,
  recipientEnvironmentAllowed, z2payEnvironmentDecision,
} from "./z2pay-core.js";
import { z2payRequest } from "./providers/z2pay.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const sha = (v) => createHash("sha256").update(v).digest("hex");

function sendError(reply, error) {
  if (error instanceof ChargeError)
    return reply.code(error.status).send({ error: { code: error.code, message: error.message } });
  throw error;
}

export async function findProductRecipient(pool, product, participantId) {
  const result = await pool.query(
    `select p.id as participant_id, p.display_name, p.tax_id,
            coalesce(r.kyc_status, p.kyc_status)::text as kyc_status,
            r.external_recipient_id, r.provider_status,
            coalesce(r.contract_signature_required, false) as contract_signature_required,
            r.pix_key_type, r.pix_key, l.external_organization_id
       from public.zp_product_organization_links l
       join public.zp_participants p on p.id = l.participant_id
       left join public.zp_provider_recipients r
         on r.participant_id = p.id and r.provider_code = 'z2pay'
      where l.product_id = $1 and p.id = $2`,
    [product.id, participantId]);
  return result.rows[0] ?? null;
}

/** Atualiza KYC/contrato/chave a partir de GET /recipients/:id. */
export async function syncRecipientFromProvider(pool, participantId, externalRecipientId) {
  const response = await z2payRequest({
    method: "GET",
    path: `/recipients/${encodeURIComponent(externalRecipientId)}`,
  });
  const data = response.data?.data ?? response.data;
  const providerStatus = typeof data?.status === "string" ? data.status : null;
  const kycStatus = mapRecipientStatus(providerStatus);
  const contractRequired = typeof data?.contract?.signatureRequired === "boolean"
    ? data.contract.signatureRequired : null;
  await pool.query(
    `update public.zp_provider_recipients
        set provider_status = coalesce($2, provider_status),
            onboarding_status = coalesce($3, onboarding_status),
            kyc_status = coalesce($3::public.zp_kyc_status, kyc_status),
            contract_signature_required = coalesce($4, contract_signature_required),
            pix_key_type = coalesce($5, pix_key_type),
            pix_key = coalesce($6, pix_key),
            last_synced_at = now(), updated_at = now()
      where participant_id = $1 and provider_code = 'z2pay'`,
    [participantId, providerStatus, kycStatus, contractRequired,
     typeof data?.pixKeyType === "string" ? data.pixKeyType : null,
     typeof data?.pixKey === "string" ? data.pixKey : null]);
  if (kycStatus)
    await pool.query(
      "update public.zp_participants set kyc_status = $2::public.zp_kyc_status, updated_at = now() where id = $1",
      [participantId, kycStatus]);
  return { providerStatus, kycStatus, contractSignatureRequired: contractRequired, data };
}

async function internalBalance(client, participantId, environment) {
  const splits = await client.query(
    `select coalesce(sum(amount_minor) filter (where status = 'paid'), 0)::text as paid,
            coalesce(sum(amount_minor) filter (where status = 'pending'), 0)::text as pending
       from public.zp_charge_split_entries e
       join public.zp_charges c on c.id = e.charge_id
      where e.participant_id = $1 and c.environment = $2`,
    [participantId, environment]);
  const withdrawals = await client.query(
    `select amount_minor::text as amount_minor, status::text as status
       from public.zp_payout_requests
      where participant_id = $1 and environment = $2`,
    [participantId, environment]);
  return computeRecipientBalance({
    paidSplitMinor: Number(splits.rows[0].paid),
    pendingSplitMinor: Number(splits.rows[0].pending),
    withdrawals: withdrawals.rows.map((w) => ({
      amountMinor: Number(w.amount_minor), status: w.status,
    })),
  });
}

const publicWithdrawal = (row) => ({
  id: row.id,
  participant_id: row.participant_id,
  amount: fromMinor(row.amount_minor),
  currency: row.currency,
  status: row.status,
  provider: row.provider_code,
  provider_withdrawal_id: row.external_payout_id ?? null,
  fee: row.fee_minor == null ? null : fromMinor(row.fee_minor),
  net_amount: row.net_amount_minor == null ? null : fromMinor(row.net_amount_minor),
  pix_key_type: row.pix_key_type ?? null,
  simulated: row.provider_code === "sandbox",
  failure_code: row.failure_code ?? null,
  requested_at: row.requested_at ? new Date(row.requested_at).toISOString() : null,
  paid_at: row.paid_at ? new Date(row.paid_at).toISOString() : null,
});

const WITHDRAWAL_COLUMNS = `id, participant_id, provider_code, external_payout_id,
  amount_minor::text, currency, status::text, pix_key_type, fee_minor::text,
  net_amount_minor::text, failure_code, failure_message, request_hash,
  requested_at, paid_at, created_at, updated_at`;

export async function registerRecipientBalanceRoutes(app, pool) {
  app.get("/api/v1/recipients/:participantId/balance", async (request, reply) => {
    const product = await authenticateProductApiKey(pool, request, reply, "recipients:read", "contract");
    if (!product) return;
    try {
      const id = request.params.participantId;
      if (!UUID_RE.test(id)) throw new ChargeError("Recebedor não encontrado.", 404, "recipient_not_found");
      const recipient = await findProductRecipient(pool, product, id);
      if (!recipient) throw new ChargeError("Recebedor não encontrado para este produto.", 404, "recipient_not_found");
      const balance = await internalBalance(pool, id, product.environment);
      const result = {
        participant_id: id,
        external_recipient_id: recipient.external_recipient_id,
        kyc_status: recipient.kyc_status,
        provider_status: recipient.provider_status,
        contract_signature_required: recipient.contract_signature_required,
        currency: "BRL",
        available: fromMinor(balance.availableMinor),
        paid_split: fromMinor(balance.paidSplitMinor),
        pending_split: fromMinor(balance.pendingSplitMinor),
        withdrawn: fromMinor(balance.withdrawnMinor),
        provider_balance: null,
      };
      // Carteira na Z2PAY: quanto a liquidação já liberou p/ sacar.
      if ((process.env.ZAILOM_PAY_CHARGE_PROVIDER ?? "sandbox") === "z2pay" &&
          recipient.external_recipient_id &&
          z2payEnvironmentDecision(product.environment, process.env).ok) {
        try {
          const response = await z2payRequest({
            method: "GET",
            path: `/wallets/owner/${encodeURIComponent(recipient.external_recipient_id)}/balance`,
          });
          const balances = response.data?.balances ?? response.data?.data?.balances ?? [];
          const brl = balances.find((b) => b?.currency === "BRL") ?? balances[0];
          if (brl) result.provider_balance = {
            available: fromMinor(brl.availableBalance ?? 0),
            pending: fromMinor(brl.pendingBalance ?? 0),
            blocked: fromMinor(brl.blockedBalance ?? 0),
            withdrawable: fromMinor(brl.withdrawableBalance ?? 0),
            retained: fromMinor(brl.retainedBalance ?? 0),
          };
        } catch (error) {
          result.provider_balance_error = error.code ?? "Z2PAY_REQUEST_FAILED";
        }
      }
      return result;
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/v1/recipients/:participantId/withdrawals", async (request, reply) => {
    const product = await authenticateProductApiKey(pool, request, reply, "payouts:write", "contract");
    if (!product) return;
    try {
      const id = request.params.participantId;
      if (!UUID_RE.test(id)) throw new ChargeError("Recebedor não encontrado.", 404, "recipient_not_found");
      const body = request.body ?? {};
      const amountMinor = toMinor(body.amount);
      const pixKey = typeof body.pix_key === "string" ? body.pix_key : null;
      const pixKeyType = typeof body.pix_key_type === "string" ? body.pix_key_type : null;
      const headerKey = typeof request.headers["idempotency-key"] === "string"
        ? request.headers["idempotency-key"].trim() : "";
      if (!/^[A-Za-z0-9_.:-]{8,200}$/.test(headerKey))
        throw new ChargeError("Informe o header Idempotency-Key do saque.", 400, "invalid_idempotency_key");
      const idempotencyKey = `withdrawal:${product.code}:${product.environment}:${headerKey}`;
      const requestHash = sha(JSON.stringify({ id, amountMinor, pixKey, pixKeyType }));

      const existing = await pool.query(
        `select ${WITHDRAWAL_COLUMNS} from public.zp_payout_requests where idempotency_key = $1`,
        [idempotencyKey]);
      if (existing.rowCount) {
        if (existing.rows[0].request_hash && existing.rows[0].request_hash !== requestHash)
          throw new ChargeError("Esta chave de idempotência já foi usada com dados diferentes.", 409, "idempotency_conflict");
        return reply.code(200).send(publicWithdrawal(existing.rows[0]));
      }

      let recipient = await findProductRecipient(pool, product, id);
      if (!recipient) throw new ChargeError("Recebedor não encontrado para este produto.", 404, "recipient_not_found");

      const providerMode = (process.env.ZAILOM_PAY_CHARGE_PROVIDER ?? "sandbox").trim().toLowerCase();
      if (providerMode === "z2pay") {
        if (!z2payEnvironmentDecision(product.environment, process.env).ok)
          throw new ChargeError("Saque indisponível no momento. Tente novamente mais tarde.", 503, "charge_provider_not_ready");
        if (!recipient.external_recipient_id)
          throw new ChargeError("Cadastro de recebedor ainda não concluído: o saque só é liberado depois da aprovação (KYC).", 422, "recipient_not_onboarded");
        // KYC/contrato frescos antes de mexer com dinheiro.
        await syncRecipientFromProvider(pool, id, recipient.external_recipient_id)
          .catch(() => { throw new ChargeError("Saque indisponível no momento. Tente novamente mais tarde.", 503, "charge_provider_not_ready"); });
        recipient = await findProductRecipient(pool, product, id);
        if (recipient.contract_signature_required)
          throw new ChargeError("Assine o contrato do recebedor para liberar o saque.", 409, "withdrawal_contract_signature_required");
      } else if (product.environment === "production") {
        throw new ChargeError("Saque indisponível no momento. Tente novamente mais tarde.", 503, "charge_provider_not_ready");
      }

      // Reserva o saldo numa transação (lock por participante) e só
      // então chama o provedor; falha do provedor marca failed e o
      // saldo volta.
      const client = await pool.connect();
      let withdrawal;
      try {
        await client.query("begin");
        await client.query("select pg_advisory_xact_lock(hashtext($1))", [`withdrawal:${id}:${product.environment}`]);
        const balance = await internalBalance(client, id, product.environment);
        const checked = assertWithdrawalAllowed({
          kycStatus: recipient.kyc_status,
          amountMinor,
          availableMinor: balance.availableMinor,
          pixKey, pixKeyType,
          registeredPixKey: recipient.pix_key,
          registeredPixKeyType: recipient.pix_key_type,
          holderDocument: recipient.tax_id,
        });
        const inserted = await client.query(
          `insert into public.zp_payout_requests
             (participant_id, product_id, provider_code, amount_minor, currency,
              status, idempotency_key, environment, pix_key_type, pix_key,
              request_hash, metadata)
           values ($1,$2,$3,$4,'BRL','requested',$5,$6,$7,$8,$9,$10::jsonb)
           returning ${WITHDRAWAL_COLUMNS}`,
          [id, product.id, providerMode === "z2pay" ? "z2pay" : "sandbox",
           amountMinor, idempotencyKey, product.environment,
           checked.pixKeyType, checked.pixKey, requestHash,
           JSON.stringify({ externalOrganizationId: recipient.external_organization_id })]);
        withdrawal = inserted.rows[0];
        await client.query("commit");
      } catch (error) {
        await client.query("rollback").catch(() => {});
        if (error.code === "23505") {
          const winner = await pool.query(
            `select ${WITHDRAWAL_COLUMNS} from public.zp_payout_requests where idempotency_key = $1`,
            [idempotencyKey]);
          if (winner.rowCount) return reply.code(200).send(publicWithdrawal(winner.rows[0]));
        }
        throw error;
      } finally {
        client.release();
      }

      if (providerMode !== "z2pay") {
        // Sandbox simulado: pago na hora, sem dinheiro real.
        const done = await pool.query(
          `update public.zp_payout_requests
              set status = 'paid', fee_minor = 0, net_amount_minor = amount_minor,
                  paid_at = now(), processed_at = now(), updated_at = now()
            where id = $1 returning ${WITHDRAWAL_COLUMNS}`, [withdrawal.id]);
        return reply.code(201).send(publicWithdrawal(done.rows[0]));
      }

      try {
        // Teto da carteira Z2PAY (liquidação/retenção) antes de pedir.
        const wallet = await z2payRequest({
          method: "GET",
          path: `/wallets/owner/${encodeURIComponent(recipient.external_recipient_id)}/balance`,
        });
        const balances = wallet.data?.balances ?? wallet.data?.data?.balances ?? [];
        const brl = balances.find((b) => b?.currency === "BRL") ?? balances[0];
        if (brl && Number.isInteger(brl.withdrawableBalance) && amountMinor > brl.withdrawableBalance)
          throw new ChargeError(
            "Parte do saldo ainda está em liquidação na Z2PAY e não pode ser sacada agora.",
            422, "insufficient_provider_balance");
        const response = await z2payRequest({
          method: "POST",
          path: "/withdrawals",
          body: { recipientId: recipient.external_recipient_id, amount: amountMinor, currency: "BRL" },
          idempotencyKey: `withdrawal:${withdrawal.id}`,
        });
        const data = response.data?.data ?? response.data;
        if (!data || typeof data.id !== "string" || !data.id.startsWith("wdr_"))
          throw new ChargeError("Saque indisponível no momento. Tente novamente mais tarde.", 502, "charge_provider_invalid_response");
        const statusMap = {
          requested: "requested", approved: "approved", processing: "processing",
          paid: "paid", rejected: "failed", failed: "failed", cancelled: "cancelled",
        };
        const done = await pool.query(
          `update public.zp_payout_requests
              set external_payout_id = $2, status = $3::public.zp_payout_status,
                  fee_minor = $4, net_amount_minor = $5,
                  paid_at = case when $3 = 'paid' then coalesce($6::timestamptz, now()) else paid_at end,
                  processed_at = now(), updated_at = now()
            where id = $1 returning ${WITHDRAWAL_COLUMNS}`,
          [withdrawal.id, data.id, statusMap[data.status] ?? "requested",
           Number.isInteger(data.fee) ? data.fee : null,
           Number.isInteger(data.netAmount) ? data.netAmount : null,
           data.paidAt ?? null]);
        return reply.code(201).send(publicWithdrawal(done.rows[0]));
      } catch (error) {
        await pool.query(
          `update public.zp_payout_requests
              set status = 'failed', failure_code = $2, failure_message = $3,
                  processed_at = now(), updated_at = now()
            where id = $1`,
          [withdrawal.id, error.code ?? "Z2PAY_REQUEST_FAILED",
           "Pedido recusado antes da confirmação do provedor; saldo devolvido."]);
        if (error instanceof ChargeError) throw error;
        throw new ChargeError(
          "Não foi possível solicitar o saque agora. Tente novamente em instantes.",
          error.status === 409 ? 409 : 502, error.code ?? "charge_provider_error");
      }
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/api/v1/recipients/:participantId/withdrawals", async (request, reply) => {
    const product = await authenticateProductApiKey(pool, request, reply, "payouts:read", "contract");
    if (!product) return;
    try {
      const id = request.params.participantId;
      if (!UUID_RE.test(id)) throw new ChargeError("Recebedor não encontrado.", 404, "recipient_not_found");
      const recipient = await findProductRecipient(pool, product, id);
      if (!recipient) throw new ChargeError("Recebedor não encontrado para este produto.", 404, "recipient_not_found");
      const result = await pool.query(
        `select ${WITHDRAWAL_COLUMNS} from public.zp_payout_requests
          where participant_id = $1 and product_id = $2 and environment = $3
          order by requested_at desc limit 100`,
        [id, product.id, product.environment]);
      return { withdrawals: result.rows.map(publicWithdrawal) };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Cancela saque ainda requested (POST /withdrawals/:id/cancel).
  app.post("/api/v1/recipients/:participantId/withdrawals/:withdrawalId/cancel", async (request, reply) => {
    const product = await authenticateProductApiKey(pool, request, reply, "payouts:write", "contract");
    if (!product) return;
    try {
      const { participantId, withdrawalId } = request.params;
      if (!UUID_RE.test(participantId) || !UUID_RE.test(withdrawalId))
        throw new ChargeError("Saque não encontrado.", 404, "withdrawal_not_found");
      const found = await pool.query(
        `select ${WITHDRAWAL_COLUMNS} from public.zp_payout_requests
          where id = $1 and participant_id = $2 and product_id = $3`,
        [withdrawalId, participantId, product.id]);
      if (!found.rowCount) throw new ChargeError("Saque não encontrado.", 404, "withdrawal_not_found");
      const withdrawal = found.rows[0];
      if (withdrawal.status === "cancelled") return publicWithdrawal(withdrawal);
      if (withdrawal.status !== "requested")
        throw new ChargeError("Só é possível cancelar um saque ainda em análise.", 409, "invalid_transition");
      if (withdrawal.provider_code === "z2pay" && withdrawal.external_payout_id) {
        if (!recipientEnvironmentAllowed(product.environment, process.env))
          throw new ChargeError("Cancelamento indisponível no momento.", 503, "charge_provider_not_ready");
        await z2payRequest({
          method: "POST",
          path: `/withdrawals/${encodeURIComponent(withdrawal.external_payout_id)}/cancel`,
          idempotencyKey: `withdrawal-cancel:${withdrawal.id}`,
        }).catch((error) => {
          throw new ChargeError("Não foi possível cancelar o saque agora.", 502, error.code ?? "charge_provider_error");
        });
      }
      const done = await pool.query(
        `update public.zp_payout_requests
            set status = 'cancelled', processed_at = now(), updated_at = now()
          where id = $1 returning ${WITHDRAWAL_COLUMNS}`, [withdrawalId]);
      return publicWithdrawal(done.rows[0]);
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
