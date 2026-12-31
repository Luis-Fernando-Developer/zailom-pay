// Zailom Pay — saldo e saque por recebedor (contrato com o Booking).
//
// Saldo interno = divisões pagas do participante menos saques
// vivos, líquido de estorno: fatia paga vale amount - revertido
// confirmado - parte retida por estorno em processamento (o retido
// da política de cancelamento continua no saldo; só a parte em
// estorno sai do sacável). Estorno confirmado pode deixar o saldo
// negativo se quem recebeu já sacou. No provider z2pay, o teto do saque também
// respeita o withdrawableBalance da carteira na Z2PAY
// (GET /wallets/owner/:ownerId/balance — liquidação pode segurar parte).
//
// Reservas informadas pelo Booking (ex.: salário de funcionário fixo,
// que não tem carteira; datas configuradas no Booking):
// POST/GET /api/v1/recipients/:participantId/reserves,
// POST .../reserves/:id/release, POST .../reserves/:id/execute.
// Saldo disponível já desconta reserva ativa; saque da empresa só do
// não reservado. Execução do salário via PIX a terceiro não existe na
// documentação Z2PAY (saque só p/ conta validada do próprio
// recebedor): provider z2pay recusa documentada e a reserva fica
// ativa; sandbox simulado marca pago fictício.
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
  assertReserveAllowed, assertWithdrawalAllowed, computeRecipientBalance,
  isRecipientKycApproved, mapRecipientStatus, normalizePixKey, pixKeyTypeOf,
  recipientApprovalProven, recipientBalanceStatus, z2payProofEnvironment,
  recipientEnvironmentAllowed, salaryExecutionDecision,
  z2payEnvironmentDecision,
} from "./z2pay-core.js";
import { z2payRequest } from "./providers/z2pay.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const sha = (v) => createHash("sha256").update(v).digest("hex");

function sendError(reply, error) {
  if (error instanceof ChargeError)
    return reply.code(error.status).send({ error: { code: error.code, message: error.message } });
  throw error;
}

const RECIPIENT_PROOF_COLUMNS = `
  r.kyc_verified_at, r.kyc_verification_source, r.kyc_environment,
  r.recipient_data_locked_at, r.last_synced_at`;

export function recipientProofOf(row) {
  if (!row) return null;
  return {
    externalRecipientId: row.external_recipient_id ?? null,
    providerStatus: row.provider_status ?? null,
    kycStatus: row.kyc_status ?? null,
    kycVerifiedAt: row.kyc_verified_at ?? null,
    kycVerificationSource: row.kyc_verification_source ?? null,
    kycEnvironment: row.kyc_environment ?? null,
  };
}

/**
 * Resolve o recebedor do produto por participantId, externalRecipientId
 * (rec_...) ou externalOrganizationId — o Booking nem sempre tem o
 * participantId em mãos (empresa/sócio do mesmo titular) e isso não
 * pode virar erro genérico de saldo.
 */
export async function findProductRecipient(pool, product, participantId) {
  const result = await pool.query(
    `select p.id as participant_id, p.display_name, p.tax_id,
            coalesce(r.kyc_status, p.kyc_status)::text as kyc_status,
            r.external_recipient_id, r.provider_status,
            coalesce(r.contract_signature_required, false) as contract_signature_required,
            r.pix_key_type, r.pix_key, l.external_organization_id,
            ${RECIPIENT_PROOF_COLUMNS}
       from public.zp_product_organization_links l
       join public.zp_participants p on p.id = l.participant_id
       left join public.zp_provider_recipients r
         on r.participant_id = p.id and r.provider_code = 'z2pay'
      where l.product_id = $1
        and (p.id::text = $2 or r.external_recipient_id = $2
             or l.external_organization_id = $2)
      order by (p.id::text = $2) desc, (r.external_recipient_id = $2) desc
      limit 1`,
    [product.id, String(participantId)]);
  return result.rows[0] ?? null;
}

/**
 * Atualiza KYC/contrato/chave a partir de GET /recipients/:id.
 * Aprova só com prova: status active + análise encerrada + sem
 * pendência bloqueante, no ambiente Z2PAY configurado (validado pelo
 * host). Qualquer outro desfecho limpa a prova anterior.
 */
export async function syncRecipientFromProvider(pool, participantId, externalRecipientId) {
  const response = await z2payRequest({
    method: "GET",
    path: `/recipients/${encodeURIComponent(externalRecipientId)}`,
  });
  const data = response.data?.data ?? response.data;
  const providerStatus = typeof data?.status === "string" ? data.status : null;
  const environment = z2payProofEnvironment(process.env);
  const proven = recipientApprovalProven(data) && environment !== null;
  const kycStatus = providerStatus === "active" && !proven
    ? "under_review" : mapRecipientStatus(providerStatus);
  const contractRequired = typeof data?.contract?.signatureRequired === "boolean"
    ? data.contract.signatureRequired : null;
  await pool.query(
    // Casts explícitos: $1 sem uso e $2 como text+enum geravam 42P18
    // (indeterminate datatype) e derrubavam o sync com 502.
    `update public.zp_provider_recipients
        set provider_status = coalesce($1::text, provider_status),
            onboarding_status = coalesce($2::text, onboarding_status),
            kyc_status = coalesce($2::public.zp_kyc_status, kyc_status),
            kyc_verified_at = case when $7::boolean then now()
                                   when $2::text is not null then null
                                   else kyc_verified_at end,
            kyc_verification_source = case when $7::boolean then 'z2pay_sync'
                                           when $2::text is not null then null
                                           else kyc_verification_source end,
            kyc_environment = case when $7::boolean then $8::text
                                   when $2::text is not null then null
                                   else kyc_environment end,
            recipient_data_locked_at = coalesce(recipient_data_locked_at, now()),
            contract_signature_required = coalesce($3::boolean, contract_signature_required),
            pix_key_type = coalesce($4::text, pix_key_type),
            pix_key = coalesce($5::text, pix_key),
            last_synced_at = now(), updated_at = now()
      where provider_code = 'z2pay' and external_recipient_id = $6::text`,
    [providerStatus, kycStatus, contractRequired,
     typeof data?.pixKeyType === "string" ? data.pixKeyType : null,
     typeof data?.pixKey === "string" ? data.pixKey : null, externalRecipientId,
     proven, environment]);
  if (kycStatus)
    await pool.query(
      `update public.zp_participants p
          set kyc_status = $2::public.zp_kyc_status, updated_at = now()
        where p.id in (
          select participant_id from public.zp_provider_recipients
           where provider_code = 'z2pay' and external_recipient_id = $1)`,
      [externalRecipientId, kycStatus]);
  return { providerStatus, kycStatus, kycProof: proven, kycApproved: proven, kycEnvironment: environment, environment, testApproval: proven && environment === "sandbox", simulation: false, contractSignatureRequired: contractRequired, data };
}

async function internalBalance(client, participantId, environment) {
  const splits = await client.query(
    `select coalesce(sum(amount_minor - refunded_amount_minor
                          - refund_pending_amount_minor)
                      filter (where status = 'paid'), 0)::text as paid,
            coalesce(sum(amount_minor - refunded_amount_minor)
                      filter (where status = 'pending'), 0)::text as pending,
            coalesce(sum(refund_pending_amount_minor)
                      filter (where status in ('paid', 'refund_pending')),
                     0)::text as refund_pending,
            coalesce(sum(refunded_amount_minor), 0)::text as refunded
       from public.zp_charge_split_entries e
       join public.zp_charges c on c.id = e.charge_id
      where e.participant_id = $1 and c.environment = $2`,
    [participantId, environment]);
  const withdrawals = await client.query(
    `select amount_minor::text as amount_minor, status::text as status
       from public.zp_payout_requests
      where participant_id = $1 and environment = $2`,
    [participantId, environment]);
  const reserves = await client.query(
    `select amount_minor::text as amount_minor, status
       from public.zp_recipient_reserves
      where participant_id = $1 and environment = $2`,
    [participantId, environment]);
  return {
    ...computeRecipientBalance({
    paidSplitMinor: Number(splits.rows[0].paid),
    pendingSplitMinor: Number(splits.rows[0].pending),
    refundPendingSplitMinor: Number(splits.rows[0].refund_pending),
    withdrawals: withdrawals.rows.map((w) => ({
      amountMinor: Number(w.amount_minor), status: w.status,
    })),
    reserves: reserves.rows.map((r) => ({
      amountMinor: Number(r.amount_minor), status: r.status,
    })),
    }),
    refundedSplitMinor: Number(splits.rows[0].refunded),
  };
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
      // Aceita participantId, rec_... ou externalOrganizationId.
      const recipient = await findProductRecipient(pool, product, id);
      if (!recipient)
        throw new ChargeError(
          "Recebedor não encontrado para este produto. Confira o identificador enviado pelo Booking.",
          404, "recipient_not_found");
      // rec_... do mesmo titular pode ser compartilhado por papéis
      // (empresa/sócio) com saldos separados: não adivinhar o papel.
      if (typeof id === "string" && id.startsWith("rec_")) {
        const shared = await pool.query(
          `select count(*)::int as total
             from public.zp_product_organization_links l
             join public.zp_provider_recipients r
               on r.participant_id = l.participant_id and r.provider_code = 'z2pay'
            where l.product_id = $1 and r.external_recipient_id = $2`,
          [product.id, id]);
        if (shared.rows[0].total > 1)
          throw new ChargeError(
            "Este recebedor é compartilhado por mais de um papel do mesmo titular. Consulte o saldo pelo participantId ou externalOrganizationId do papel.",
            409, "recipient_ambiguous_use_participant_id");
      }
      const participantId = recipient.participant_id;
      // Prova vencida/ausente: tenta sincronizar antes de responder
      // zerado, para aprovação recém-concluída não parecer pendente.
      if (recipient.external_recipient_id &&
          recipientBalanceStatus(recipientProofOf(recipient), product.environment) !== "ok" &&
          recipientEnvironmentAllowed(product.environment, process.env) &&
          (!recipient.last_synced_at ||
           Date.now() - new Date(recipient.last_synced_at).getTime() > 60000)) {
        await syncRecipientFromProvider(pool, participantId, recipient.external_recipient_id)
          .catch(() => null);
        const refreshed = await findProductRecipient(pool, product, participantId);
        if (refreshed) Object.assign(recipient, refreshed);
      }
      const balance = await internalBalance(pool, participantId, product.environment);
      const proof = recipientProofOf(recipient);
      const balanceStatus = recipientBalanceStatus(proof, product.environment);
      const result = {
        participant_id: participantId,
        external_organization_id: recipient.external_organization_id,
        external_recipient_id: recipient.external_recipient_id,
        kyc_status: recipient.kyc_status,
        provider_status: recipient.provider_status,
        kyc_approved: balanceStatus === "ok",
        kyc_verified_at: recipient.kyc_verified_at ?? null,
        kyc_verification_source: recipient.kyc_verification_source ?? null,
        kyc_environment: recipient.kyc_environment ?? null,
        recipient_data_locked: Boolean(recipient.recipient_data_locked_at),
        // Sem cadastro/KYC o saldo é zero com motivo específico —
        // nunca erro genérico derrubando a tela do Booking.
        balance_status: balanceStatus,
        balance_message: balanceStatus === "ok" ? null
          : balanceStatus === "recipient_not_onboarded"
            ? "Cadastro de recebedor ainda não concluído; saldo zerado até a aprovação (KYC)."
            : "Cadastro ainda não aprovado (KYC) na Z2PAY; saldo zerado para saque até a aprovação.",
        contract_signature_required: recipient.contract_signature_required,
        currency: "BRL",
        available: fromMinor(balance.availableMinor),
        reserved: fromMinor(balance.reservedMinor),
        gross_available: fromMinor(balance.grossAvailableMinor),
        paid_split: fromMinor(balance.paidSplitMinor),
        pending_split: fromMinor(balance.pendingSplitMinor),
        // Parte retida por estorno em processamento: não sacável
        // até o provedor confirmar (reverte) ou recusar (volta ao
        // saldo). O retido da política já está em paid_split.
        refund_pending_split: fromMinor(balance.refundPendingSplitMinor),
        // Já revertido por estorno confirmado (integral ou parcial).
        refunded_split: fromMinor(balance.refundedSplitMinor ?? 0),
        withdrawn: fromMinor(balance.withdrawnMinor),
        provider_balance: null,
        provider_balance_error: null,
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
          else result.provider_balance_error = {
            code: "provider_balance_not_found",
            message: "A Z2PAY não retornou carteira BRL para este recebedor; o saldo interno acima continua válido.",
          };
        } catch (error) {
          result.provider_balance_error = {
            code: error.code ?? "provider_balance_unavailable",
            message: "Saldo da carteira na Z2PAY indisponível agora; o saldo interno acima continua válido.",
          };
        }
      }
      return result;
    } catch (error) {
      if (error instanceof ChargeError) return sendError(reply, error);
      request.log?.error({ err: error }, "Recipient balance failed");
      return reply.code(503).send({ error: {
        code: "balance_unavailable",
        message: "Saldo temporariamente indisponível. Tente novamente em instantes.",
      }});
    }
  });

  app.post("/api/v1/recipients/:participantId/withdrawals", async (request, reply) => {
    const product = await authenticateProductApiKey(pool, request, reply, "payouts:write", "contract");
    if (!product) return;
    try {
      let id = request.params.participantId;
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
      id = recipient.participant_id;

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
          kycApproved: isRecipientKycApproved(
            recipientProofOf(recipient), product.environment),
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
      let id = request.params.participantId;
      const recipient = await findProductRecipient(pool, product, id);
      if (!recipient) throw new ChargeError("Recebedor não encontrado para este produto.", 404, "recipient_not_found");
      id = recipient.participant_id;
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
      const { participantId: participantRef, withdrawalId } = request.params;
      if (!UUID_RE.test(withdrawalId))
        throw new ChargeError("Saque não encontrado.", 404, "withdrawal_not_found");
      const recipient = await findProductRecipient(pool, product, participantRef);
      if (!recipient) throw new ChargeError("Recebedor não encontrado para este produto.", 404, "recipient_not_found");
      const participantId = recipient.participant_id;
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

  const RESERVE_COLUMNS = `id, participant_id, purpose, amount_minor::text,
    currency, status, external_reference, scheduled_date,
    beneficiary_name, beneficiary_pix_key_type, execution_status,
    failure_code, executed_at, released_at, request_hash, created_at, updated_at`;
  const publicReserve = (row) => ({
    id: row.id,
    participant_id: row.participant_id,
    purpose: row.purpose,
    amount: fromMinor(row.amount_minor),
    currency: row.currency,
    status: row.status,
    external_reference: row.external_reference ?? null,
    scheduled_date: row.scheduled_date
      ? new Date(row.scheduled_date).toISOString().slice(0, 10) : null,
    beneficiary_name: row.beneficiary_name ?? null,
    beneficiary_pix_key_type: row.beneficiary_pix_key_type ?? null,
    execution_status: row.execution_status,
    failure_code: row.failure_code ?? null,
    executed_at: row.executed_at ? new Date(row.executed_at).toISOString() : null,
    created_at: row.created_at ? new Date(row.created_at).toISOString() : null,
  });

  // Reserva informada pelo Booking sobre a carteira (salário etc.).
  app.post("/api/v1/recipients/:participantId/reserves", async (request, reply) => {
    const product = await authenticateProductApiKey(pool, request, reply, "payouts:write", "contract");
    if (!product) return;
    try {
      let id = request.params.participantId;
      const body = request.body ?? {};
      const amountMinor = toMinor(body.amount);
      const purpose = body.purpose === "salary" ? "salary" : "other";
      const externalReference = typeof body.external_reference === "string"
        ? body.external_reference.slice(0, 160) : null;
      const scheduledDate = typeof body.scheduled_date === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(body.scheduled_date) ? body.scheduled_date : null;
      if (body.scheduled_date && !scheduledDate)
        throw new ChargeError("Data programada inválida (use AAAA-MM-DD).", 400, "invalid_scheduled_date");
      const beneficiary = body.beneficiary && typeof body.beneficiary === "object" ? body.beneficiary : {};
      const beneficiaryName = typeof beneficiary.name === "string" ? beneficiary.name.slice(0, 200) : null;
      const beneficiaryDocument = typeof beneficiary.document === "string"
        ? beneficiary.document.replace(/\D/g, "") : null;
      const beneficiaryPixKeyRaw = typeof beneficiary.pix_key === "string" ? beneficiary.pix_key : null;
      const beneficiaryPixKeyType = typeof beneficiary.pix_key_type === "string"
        ? beneficiary.pix_key_type.toLowerCase()
        : (beneficiaryPixKeyRaw ? pixKeyTypeOf(beneficiaryPixKeyRaw) : null);
      const beneficiaryPixKey = beneficiaryPixKeyRaw
        ? normalizePixKey(beneficiaryPixKeyType, beneficiaryPixKeyRaw) : null;
      if (purpose === "salary" && (!beneficiaryName || !beneficiaryPixKey ||
          ![11, 14].includes(beneficiaryDocument?.length ?? 0)))
        throw new ChargeError(
          "Reserva de salário exige beneficiário com nome, CPF/CNPJ e chave PIX.",
          400, "invalid_beneficiary");
      const headerKey = typeof request.headers["idempotency-key"] === "string"
        ? request.headers["idempotency-key"].trim() : "";
      if (!/^[A-Za-z0-9_.:-]{8,200}$/.test(headerKey))
        throw new ChargeError("Informe o header Idempotency-Key da reserva.", 400, "invalid_idempotency_key");
      const idempotencyKey = `reserve:${product.code}:${product.environment}:${headerKey}`;
      const requestHash = sha(JSON.stringify({
        id, amountMinor, purpose, externalReference, scheduledDate,
        beneficiaryName, beneficiaryDocument, beneficiaryPixKey, beneficiaryPixKeyType,
      }));
      const existing = await pool.query(
        `select ${RESERVE_COLUMNS} from public.zp_recipient_reserves where idempotency_key = $1`,
        [idempotencyKey]);
      if (existing.rowCount) {
        if (existing.rows[0].request_hash && existing.rows[0].request_hash !== requestHash)
          throw new ChargeError("Esta chave de idempotência já foi usada com dados diferentes.", 409, "idempotency_conflict");
        return reply.code(200).send(publicReserve(existing.rows[0]));
      }
      let recipient = await findProductRecipient(pool, product, id);
      if (!recipient) throw new ChargeError("Recebedor não encontrado para este produto.", 404, "recipient_not_found");
      id = recipient.participant_id;
      if (recipient.external_recipient_id &&
          recipientEnvironmentAllowed(product.environment, process.env)) {
        await syncRecipientFromProvider(pool, id, recipient.external_recipient_id)
          .catch(() => null);
        recipient = await findProductRecipient(pool, product, id) ?? recipient;
      }
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query("select pg_advisory_xact_lock(hashtext($1))", [`withdrawal:${id}:${product.environment}`]);
        const balance = await internalBalance(client, id, product.environment);
        assertReserveAllowed({
          kycApproved: isRecipientKycApproved(
            recipientProofOf(recipient), product.environment),
          amountMinor,
          availableMinor: balance.availableMinor,
        });
        const inserted = await client.query(
          `insert into public.zp_recipient_reserves
             (participant_id, product_id, environment, purpose, amount_minor,
              external_reference, scheduled_date, beneficiary_name,
              beneficiary_document, beneficiary_pix_key_type,
              beneficiary_pix_key, idempotency_key, request_hash)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
           returning ${RESERVE_COLUMNS}`,
          [id, product.id, product.environment, purpose, amountMinor,
           externalReference, scheduledDate, beneficiaryName,
           beneficiaryDocument, beneficiaryPixKeyType, beneficiaryPixKey,
           idempotencyKey, requestHash]);
        await client.query("commit");
        return reply.code(201).send(publicReserve(inserted.rows[0]));
      } catch (error) {
        await client.query("rollback").catch(() => {});
        if (error.code === "23505") {
          const winner = await pool.query(
            `select ${RESERVE_COLUMNS} from public.zp_recipient_reserves where idempotency_key = $1`,
            [idempotencyKey]);
          if (winner.rowCount) return reply.code(200).send(publicReserve(winner.rows[0]));
        }
        throw error;
      } finally {
        client.release();
      }
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/api/v1/recipients/:participantId/reserves", async (request, reply) => {
    const product = await authenticateProductApiKey(pool, request, reply, "payouts:read", "contract");
    if (!product) return;
    try {
      let id = request.params.participantId;
      const recipient = await findProductRecipient(pool, product, id);
      if (!recipient) throw new ChargeError("Recebedor não encontrado para este produto.", 404, "recipient_not_found");
      id = recipient.participant_id;
      const result = await pool.query(
        `select ${RESERVE_COLUMNS} from public.zp_recipient_reserves
          where participant_id = $1 and product_id = $2 and environment = $3
          order by created_at desc limit 100`,
        [id, product.id, product.environment]);
      return { reserves: result.rows.map(publicReserve) };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/v1/recipients/:participantId/reserves/:reserveId/release", async (request, reply) => {
    const product = await authenticateProductApiKey(pool, request, reply, "payouts:write", "contract");
    if (!product) return;
    try {
      const { participantId: participantRef, reserveId } = request.params;
      if (!UUID_RE.test(reserveId))
        throw new ChargeError("Reserva não encontrada.", 404, "reserve_not_found");
      const recipient = await findProductRecipient(pool, product, participantRef);
      if (!recipient) throw new ChargeError("Recebedor não encontrado para este produto.", 404, "recipient_not_found");
      const participantId = recipient.participant_id;
      const done = await pool.query(
        `update public.zp_recipient_reserves
            set status = 'released', execution_status = 'released',
                released_at = now(), updated_at = now()
          where id = $1 and participant_id = $2 and product_id = $3 and status = 'active'
          returning ${RESERVE_COLUMNS}`,
        [reserveId, participantId, product.id]);
      if (!done.rowCount) {
        const found = await pool.query(
          `select ${RESERVE_COLUMNS} from public.zp_recipient_reserves
            where id = $1 and participant_id = $2 and product_id = $3`,
          [reserveId, participantId, product.id]);
        if (!found.rowCount) throw new ChargeError("Reserva não encontrada.", 404, "reserve_not_found");
        return publicReserve(found.rows[0]);
      }
      return publicReserve(done.rows[0]);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Ponto de execução do salário: sandbox simulado paga fictício;
  // provider z2pay recusa documentada (sem transferência a terceiro
  // na doc) e a reserva segue ativa, sem mover dinheiro.
  app.post("/api/v1/recipients/:participantId/reserves/:reserveId/execute", async (request, reply) => {
    const product = await authenticateProductApiKey(pool, request, reply, "payouts:write", "contract");
    if (!product) return;
    try {
      const { participantId: participantRef, reserveId } = request.params;
      if (!UUID_RE.test(reserveId))
        throw new ChargeError("Reserva não encontrada.", 404, "reserve_not_found");
      const recipient = await findProductRecipient(pool, product, participantRef);
      if (!recipient) throw new ChargeError("Recebedor não encontrado para este produto.", 404, "recipient_not_found");
      const participantId = recipient.participant_id;
      const found = await pool.query(
        `select ${RESERVE_COLUMNS} from public.zp_recipient_reserves
          where id = $1 and participant_id = $2 and product_id = $3`,
        [reserveId, participantId, product.id]);
      if (!found.rowCount) throw new ChargeError("Reserva não encontrada.", 404, "reserve_not_found");
      const reserve = found.rows[0];
      if (reserve.status === "consumed") return publicReserve(reserve);
      if (reserve.status !== "active")
        throw new ChargeError("Esta reserva não está ativa.", 409, "invalid_transition");
      const providerMode = (process.env.ZAILOM_PAY_CHARGE_PROVIDER ?? "sandbox").trim().toLowerCase();
      const decision = salaryExecutionDecision(providerMode, product.environment);
      if (!decision.ok) {
        await pool.query(
          `update public.zp_recipient_reserves
              set execution_status = 'refused', failure_code = $2, updated_at = now()
            where id = $1`,
          [reserveId, decision.code]);
        throw new ChargeError(decision.message, 503, decision.code);
      }
      const done = await pool.query(
        `update public.zp_recipient_reserves
            set status = 'consumed', execution_status = 'paid_simulated',
                executed_at = now(), failure_code = null, updated_at = now()
          where id = $1 and status = 'active'
          returning ${RESERVE_COLUMNS}`,
        [reserveId]);
      return { ...publicReserve(done.rows[0] ?? reserve), simulated: true };
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
