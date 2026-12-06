import { randomUUID } from "node:crypto";
import { getCurrentUser } from "./auth.js";
import { z2payRequest } from "./providers/z2pay.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function requireAdmin(pool, request, reply) {
  const user = await getCurrentUser(pool, request);
  if (!user) { reply.code(401).send({ error: "Autenticação necessária." }); return null; }
  if (!["superadmin", "admin"].includes(user.role)) { reply.code(403).send({ error: "Permissão insuficiente." }); return null; }
  return user;
}

function safeProviderError(error) {
  return {
    code: error.code ?? "Z2PAY_REQUEST_FAILED",
    message: error.status ? `Z2PAY respondeu HTTP ${error.status}.` : "Não foi possível confirmar o resultado da operação na Z2PAY.",
    status: error.status ?? null
  };
}

export async function registerZ2PayRecipientRoutes(app, pool) {
  app.post("/api/v1/admin/participants/:id/z2pay/onboard", async (request, reply) => {
    const user = await requireAdmin(pool, request, reply);
    if (!user) return;
    const { id } = request.params;
    if (!UUID_RE.test(id)) return reply.code(400).send({ error: "ID do participante inválido." });
    if (process.env.Z2PAY_ENVIRONMENT !== "sandbox" && process.env.Z2PAY_ENVIRONMENT !== "production")
      return reply.code(503).send({ error: "Ambiente Z2PAY não configurado." });

    const participantResult = await pool.query(
      `select p.id, p.display_name, p.email, p.tax_id, p.status, p.metadata->>'personName' as person_name, r.external_recipient_id
         from public.zp_participants p
         left join public.zp_provider_recipients r
           on r.participant_id=p.id and r.provider_code='z2pay'
        where p.id=$1`,
      [id],
    );
    if (!participantResult.rowCount) return reply.code(404).send({ error: "Participante não encontrado." });
    const participant = participantResult.rows[0];
    if (participant.status !== "active") return reply.code(409).send({ error: "Ative o participante antes de iniciar o onboarding." });
    if (participant.external_recipient_id) return reply.code(409).send({ error: "Este participante já possui recebedor Z2PAY vinculado.", externalRecipientId: participant.external_recipient_id });
    if (!participant.email || !participant.tax_id) return reply.code(400).send({ error: "O participante precisa ter e-mail e CPF/CNPJ cadastrados." });
    if (![11, 14].includes(participant.tax_id.replace(/\D/g, "").length))
      return reply.code(400).send({ error: "CPF/CNPJ do participante inválido." });

    const document = participant.tax_id.replace(/\D/g, "");
    const personName = typeof participant.person_name === "string" ? participant.person_name.trim() : "";
    if (document.length === 11 && !personName)
      return reply.code(400).send({ error: "Para CPF, informe o nome civil completo do titular no cadastro do participante antes de criar o recebedor." });
    const providerBody = {
      name: document.length === 11 ? personName : participant.display_name,
      email: participant.email,
      document,
      type: document.length === 11 ? "individual" : "company"
    };
    const idempotencyKey = `recipient:create:${id}`;
    const client = await pool.connect();
    let operation;
    try {
      await client.query("BEGIN");
      const inserted = await client.query(
        `insert into public.zp_provider_operations
          (provider_code, operation_type, idempotency_key, status, request_payload)
         values ('z2pay','recipient.create',$1,'queued',$2::jsonb)
         on conflict (provider_code,idempotency_key) do nothing
         returning id,status,external_resource_id`,
        [idempotencyKey, JSON.stringify({ participantId: id, name: providerBody.name, type: providerBody.type, documentLast4: document.slice(-4) })],
      );
      if (inserted.rowCount) operation = inserted.rows[0];
      else {
        const existing = await client.query(
          "select id,status,external_resource_id from public.zp_provider_operations where provider_code='z2pay' and idempotency_key=$1 for update",
          [idempotencyKey],
        );
        operation = existing.rows[0];
      }
      if (operation.status === "succeeded" && operation.external_resource_id) {
        await client.query("COMMIT");
        return reply.code(200).send({ alreadyCreated: true, externalRecipientId: operation.external_resource_id });
      }
      await client.query(
        "update public.zp_provider_operations set status='processing',attempts=attempts+1,updated_at=now() where id=$1",
        [operation.id],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    try {
      const response = await z2payRequest({
        method: "POST",
        path: "/recipients",
        body: providerBody,
        idempotencyKey
      });
      const recipient = response.data;
      if (!recipient || typeof recipient.id !== "string" || !recipient.id.startsWith("rec_"))
        throw new Error("Resposta da Z2PAY não contém um ID de recebedor válido.");

      const saved = await pool.query(
        `insert into public.zp_provider_recipients
          (participant_id,provider_code,external_recipient_id,onboarding_status,kyc_status,last_synced_at)
         values ($1,'z2pay',$2,'pending','pending',now())
         on conflict (participant_id,provider_code) do update
           set external_recipient_id=excluded.external_recipient_id,
               onboarding_status='pending',kyc_status='pending',
               last_synced_at=now(),updated_at=now()
         returning id,participant_id,provider_code,external_recipient_id,onboarding_status,kyc_status,last_synced_at`,
        [id, recipient.id],
      );
      await pool.query("update public.zp_participants set kyc_status='pending',updated_at=now() where id=$1", [id]);
      await pool.query(
        `update public.zp_provider_operations
            set status='succeeded',external_resource_id=$2,response_payload=$3::jsonb,
                completed_at=now(),updated_at=now(),error_code=null,error_message=null
          where id=$1`,
        [operation.id, recipient.id, JSON.stringify({ id: recipient.id, status: recipient.status ?? null })],
      );
      await pool.query(
        "insert into public.zp_auth_audit(user_id,event_type,metadata) values($1,'z2pay_recipient_created',$2::jsonb)",
        [user.id, JSON.stringify({ participantId: id, providerRecipientId: saved.rows[0].id, externalRecipientId: recipient.id })],
      );
      return reply.code(201).send({ recipient: saved.rows[0], providerStatus: recipient.status ?? null });
    } catch (error) {
      const providerError = safeProviderError(error);
      const uncertain = !error.status;
      await pool.query(
        `update public.zp_provider_operations
            set status=$2,error_code=$3,error_message=$4,updated_at=now()
          where id=$1`,
        [operation.id, uncertain ? "unknown" : "failed", providerError.code, providerError.message],
      );
      request.log.error({ err: error, participantId: id }, "Z2PAY recipient onboarding failed");
      return reply.code(error.status ?? 502).send({
        error: providerError.message,
        code: providerError.code,
        outcome: uncertain ? "unknown" : "failed",
        note: uncertain ? "O resultado pode ter sido concluído no provedor. A próxima tentativa reutilizará a mesma chave de idempotência." : undefined
      });
    }
  });

  app.post("/api/v1/admin/participants/:id/z2pay/kyc-link", async (request, reply) => {
    const user = await requireAdmin(pool, request, reply);
    if (!user) return;
    const { id } = request.params;
    if (!UUID_RE.test(id)) return reply.code(400).send({ error: "ID do participante inválido." });
    const linked = await pool.query(
      "select external_recipient_id from public.zp_provider_recipients where participant_id=$1 and provider_code='z2pay'",
      [id],
    );
    if (!linked.rowCount || !linked.rows[0].external_recipient_id)
      return reply.code(409).send({ error: "Crie e vincule o recebedor Z2PAY antes de gerar o link KYC." });

    const externalId = linked.rows[0].external_recipient_id;
    const idempotencyKey = `recipient:kyc-link:${id}:${randomUUID()}`;
    try {
      const response = await z2payRequest({
        method: "POST",
        path: `/recipients/${encodeURIComponent(externalId)}/kyc-link`,
        idempotencyKey
      });
      const kycUrl = response.data?.kycUrl;
      const expiresAt = response.data?.expiresAt;
      if (typeof kycUrl !== "string" || !kycUrl.startsWith("https://") ||
          typeof expiresAt !== "string" || Number.isNaN(Date.parse(expiresAt)))
        throw new Error("Resposta da Z2PAY não contém link KYC e validade válidos.");
      await pool.query(
        "update public.zp_provider_recipients set onboarding_status='pending',kyc_status='pending',last_synced_at=now(),updated_at=now() where participant_id=$1 and provider_code='z2pay'",
        [id],
      );
      await pool.query(
        "insert into public.zp_auth_audit(user_id,event_type,metadata) values($1,'z2pay_kyc_link_generated',$2::jsonb)",
        [user.id, JSON.stringify({ participantId: id, externalRecipientId: externalId, expiresAt })],
      );
      // The provider contract says this URL is ephemeral: return it once and do not persist it.
      return { kycUrl, expiresAt, ephemeral: true };
    } catch (error) {
      const providerError = safeProviderError(error);
      request.log.error({ err: error, participantId: id }, "Z2PAY KYC link generation failed");
      return reply.code(error.status ?? 502).send({ error: providerError.message, code: providerError.code });
    }
  });
}
