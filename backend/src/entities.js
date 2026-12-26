import { getCurrentUser } from "./auth.js";
import { changedRecipientFields } from "./z2pay-core.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PARTICIPANT_TYPES = new Set(["platform", "company", "professional", "other"]);
const KYC_STATUSES = new Set(["not_started", "pending", "under_review", "approved", "rejected", "action_required", "suspended"]);
const RECORD_STATUSES = new Set(["active", "inactive", "blocked"]);

async function requireAdmin(pool, request, reply) {
  const user = await getCurrentUser(pool, request);
  if (!user) {
    reply.code(401).send({ error: "Autenticação necessária." });
    return null;
  }
  if (!["superadmin", "admin"].includes(user.role)) {
    reply.code(403).send({ error: "Permissão insuficiente." });
    return null;
  }
  return user;
}

function cleanText(value, max = 160) {
  if (typeof value !== "string") return null;
  const result = value.trim();
  return result ? result.slice(0, max) : null;
}

function normalizeTaxId(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") return undefined;
  const digits = value.replace(/\D/g, "");
  return digits.length === 11 || digits.length === 14 ? digits : undefined;
}

function validEmail(value) {
  return typeof value === "string" && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

async function audit(client, userId, eventType, metadata) {
  await client.query(
    `insert into public.zp_auth_audit (user_id, event_type, metadata)
     values ($1, $2, $3::jsonb)`,
    [userId, eventType, JSON.stringify(metadata)],
  );
}

export async function registerEntityRoutes(app, pool) {
  app.get("/api/v1/admin/organizations", async (request, reply) => {
    if (!await requireAdmin(pool, request, reply)) return;
    const q = cleanText(request.query?.q, 100);
    const status = request.query?.status;
    if (status && !RECORD_STATUSES.has(status)) return reply.code(400).send({ error: "Filtro de status inválido." });
    const result = await pool.query(
      `select o.id, o.legal_name, o.trade_name, o.tax_id, o.status, o.created_at, o.updated_at,
              count(p.id)::int as participant_count
         from public.zp_organizations o
         left join public.zp_participants p on p.organization_id = o.id
        where ($1::text is null or o.status = $1)
          and ($2::text is null or o.legal_name ilike '%' || $2 || '%' or o.trade_name ilike '%' || $2 || '%')
        group by o.id
        order by o.created_at desc
        limit 200`,
      [status ?? null, q],
    );
    return { organizations: result.rows };
  });

  app.post("/api/v1/admin/organizations", async (request, reply) => {
    const user = await requireAdmin(pool, request, reply);
    if (!user) return;
    const body = request.body ?? {};
    const legalName = cleanText(body.legalName, 180);
    const tradeName = cleanText(body.tradeName, 180);
    const taxId = normalizeTaxId(body.taxId);
    if (!legalName && !tradeName) return reply.code(400).send({ error: "Informe a razão social ou o nome fantasia." });
    if (taxId === undefined) return reply.code(400).send({ error: "CPF/CNPJ deve conter 11 ou 14 dígitos." });

    try {
      const result = await pool.query(
        `insert into public.zp_organizations (legal_name, trade_name, tax_id)
         values ($1, $2, $3)
         returning id, legal_name, trade_name, tax_id, status, created_at`,
        [legalName, tradeName, taxId],
      );
      await pool.query(
        `insert into public.zp_auth_audit (user_id, event_type, metadata)
         values ($1, 'organization_created', $2::jsonb)`,
        [user.id, JSON.stringify({ organizationId: result.rows[0].id })],
      );
      return reply.code(201).send({ organization: result.rows[0] });
    } catch (error) {
      if (error.code === "23505") return reply.code(409).send({ error: "Já existe uma empresa cadastrada com este CPF/CNPJ." });
      throw error;
    }
  });

  app.patch("/api/v1/admin/organizations/:id", async (request, reply) => {
    const user = await requireAdmin(pool, request, reply);
    if (!user) return;
    const { id } = request.params;
    if (!UUID_RE.test(id)) return reply.code(400).send({ error: "ID da empresa inválido." });
    const body = request.body ?? {};
    const legalName = body.legalName === undefined ? undefined : cleanText(body.legalName, 180);
    const tradeName = body.tradeName === undefined ? undefined : cleanText(body.tradeName, 180);
    const taxId = body.taxId === undefined ? undefined : normalizeTaxId(body.taxId);
    const status = body.status;
    if (legalName === null && tradeName === null) return reply.code(400).send({ error: "A empresa precisa ter razão social ou nome fantasia." });
    if (taxId === undefined && body.taxId !== undefined) return reply.code(400).send({ error: "CPF/CNPJ deve conter 11 ou 14 dígitos." });
    if (status !== undefined && !RECORD_STATUSES.has(status)) return reply.code(400).send({ error: "Status inválido." });
    if ([legalName, tradeName, taxId, status].every(value => value === undefined)) return reply.code(400).send({ error: "Nenhum campo válido para atualizar." });
    const supportReason = cleanText(body.supportReason ?? body.reason, 500);
    const currentOrg = (await pool.query(
      "select legal_name, trade_name, tax_id from public.zp_organizations where id=$1", [id])).rows[0];
    if (!currentOrg) return reply.code(404).send({ error: "Empresa não encontrada." });
    const orgChanged = [
      ...(taxId !== undefined && taxId !== currentOrg.tax_id ? ["document"] : []),
      ...(legalName !== undefined && legalName !== currentOrg.legal_name ? ["legalName"] : []),
      ...(tradeName !== undefined && tradeName !== currentOrg.trade_name ? ["tradeName"] : []),
    ];
    if (orgChanged.length) {
      const locked = await pool.query(
        `select p.id from public.zp_participants p
           join public.zp_provider_recipients r
             on r.participant_id=p.id and r.provider_code='z2pay'
          where p.organization_id=$1 and r.external_recipient_id is not null
          limit 1`, [id]);
      if (locked.rowCount && (!supportReason || supportReason.length < 10))
        return reply.code(409).send({
          error: "Dados travados: já existe recebedor enviado à Z2PAY/aprovado nesta empresa. Informe supportReason (motivo do suporte) para alterar com auditoria.",
          code: "recipient_data_locked", fields: orgChanged });
      if (locked.rowCount)
        await pool.query(
          `insert into public.zp_recipient_audit_events
             (participant_id, actor_type, actor_id, action, fields, reason)
           values ($1,'admin',$2,'organization_data_support_update',$3::text[],$4)`,
          [locked.rows[0].id, user.id, orgChanged, supportReason]);
    }
    try {
      const result = await pool.query(
        `update public.zp_organizations
            set legal_name = coalesce($2, legal_name),
                trade_name = coalesce($3, trade_name),
                tax_id = case when $4::boolean then $5 else tax_id end,
                status = coalesce($6, status),
                updated_at = now()
          where id = $1
          returning id, legal_name, trade_name, tax_id, status, updated_at`,
        [id, legalName ?? null, tradeName ?? null, body.taxId !== undefined, taxId ?? null, status ?? null],
      );
      if (!result.rowCount) return reply.code(404).send({ error: "Empresa não encontrada." });
      await pool.query(
        `insert into public.zp_auth_audit (user_id, event_type, metadata)
         values ($1, 'organization_updated', $2::jsonb)`,
        [user.id, JSON.stringify({ organizationId: id, fields: orgChanged.length ? orgChanged : Object.keys(body), ...(supportReason && orgChanged.length ? { supportReason } : {}) })],
      );
      return { organization: result.rows[0] };
    } catch (error) {
      if (error.code === "23505") return reply.code(409).send({ error: "Já existe uma empresa cadastrada com este CPF/CNPJ." });
      throw error;
    }
  });

  app.get("/api/v1/admin/participants", async (request, reply) => {
    if (!await requireAdmin(pool, request, reply)) return;
    const q = cleanText(request.query?.q, 100);
    const organizationId = request.query?.organizationId;
    const status = request.query?.status;
    const kycStatus = request.query?.kycStatus;
    if (organizationId && !UUID_RE.test(organizationId)) return reply.code(400).send({ error: "organizationId inválido." });
    if (status && !RECORD_STATUSES.has(status)) return reply.code(400).send({ error: "Filtro de status inválido." });
    if (kycStatus && !KYC_STATUSES.has(kycStatus)) return reply.code(400).send({ error: "Filtro de KYC inválido." });
    const result = await pool.query(
      `select p.id, p.organization_id, o.trade_name as organization_name,
              p.external_user_id, p.participant_type, p.display_name, p.email, p.tax_id,
              p.metadata->>'personName' as person_name, p.kyc_status, p.status, p.created_at, p.updated_at,
              r.external_recipient_id, r.provider_status, r.kyc_verified_at,
              r.kyc_verification_source, r.kyc_environment, r.recipient_data_locked_at
         from public.zp_participants p
         left join public.zp_organizations o on o.id = p.organization_id
         left join public.zp_provider_recipients r
           on r.participant_id = p.id and r.provider_code = 'z2pay' 
        where ($1::uuid is null or p.organization_id = $1)
          and ($2::text is null or p.status = $2)
          and ($3::text is null or p.kyc_status::text = $3)
          and ($4::text is null or p.display_name ilike '%' || $4 || '%' or p.email ilike '%' || $4 || '%')
        order by p.created_at desc
        limit 250`,
      [organizationId ?? null, status ?? null, kycStatus ?? null, q],
    );
    return { participants: result.rows };
  });

  app.post("/api/v1/admin/participants", async (request, reply) => {
    const user = await requireAdmin(pool, request, reply);
    if (!user) return;
    const body = request.body ?? {};
    const displayName = cleanText(body.displayName, 180);
    const personName = cleanText(body.personName, 180);
    const email = body.email === undefined || body.email === null || body.email === "" ? null : cleanText(body.email, 254)?.toLowerCase();
    const taxId = normalizeTaxId(body.taxId);
    const organizationId = body.organizationId ?? null;
    const participantType = body.participantType;
    const externalUserId = cleanText(body.externalUserId, 180);
    if (body.kycStatus !== undefined)
      return reply.code(400).send({ error: "Status de KYC não é editável: só webhook/sincronização da Z2PAY provando cadastro ativo aprova.", code: "kyc_status_readonly" });
    if (!displayName) return reply.code(400).send({ error: "Informe o nome do participante." });
    if (taxId?.length === 11 && !personName) return reply.code(400).send({ error: "Para CPF, informe o nome civil completo do titular no campo Nome civil (pessoa física)." });
    if (!PARTICIPANT_TYPES.has(participantType)) return reply.code(400).send({ error: "Tipo de participante inválido." });
    if (email && !validEmail(email)) return reply.code(400).send({ error: "E-mail inválido." });
    if (taxId === undefined) return reply.code(400).send({ error: "CPF/CNPJ deve conter 11 ou 14 dígitos." });
    if (organizationId !== null && !UUID_RE.test(organizationId)) return reply.code(400).send({ error: "organizationId inválido." });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (organizationId) {
        const organization = await client.query("select id from public.zp_organizations where id = $1 and status = 'active' for share", [organizationId]);
        if (!organization.rowCount) {
          await client.query("ROLLBACK");
          return reply.code(400).send({ error: "Empresa não encontrada ou inativa." });
        }
      }
      const result = await client.query(
        `insert into public.zp_participants
          (organization_id, external_user_id, participant_type, display_name, email, tax_id, metadata)
         values ($1, $2, $3, $4, $5, $6, $7::jsonb)
         returning id, organization_id, external_user_id, participant_type, display_name, email, tax_id, metadata->>'personName' as person_name, kyc_status, status, created_at`,
        [organizationId, externalUserId, participantType, displayName, email, taxId, JSON.stringify(personName ? { personName } : {})],
      );
      await audit(client, user.id, "participant_created", { participantId: result.rows[0].id, organizationId });
      await client.query("COMMIT");
      return reply.code(201).send({ participant: result.rows[0] });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });

  app.patch("/api/v1/admin/participants/:id", async (request, reply) => {
    const user = await requireAdmin(pool, request, reply);
    if (!user) return;
    const { id } = request.params;
    if (!UUID_RE.test(id)) return reply.code(400).send({ error: "ID do participante inválido." });
    const body = request.body ?? {};
    // KYC nunca é manual — nem em sandbox, nem no painel. Só webhook
    // assinado ou sincronização da Z2PAY provando "active" aprova.
    if (body.kycStatus !== undefined)
      return reply.code(400).send({
        error: "Status de KYC não é editável: só webhook/sincronização da Z2PAY provando cadastro ativo aprova. Use Criar/atualizar recebedor e o link de verificação gerado automaticamente.",
        code: "kyc_status_readonly" });
    const displayName = body.displayName === undefined ? undefined : cleanText(body.displayName, 180);
    const personName = body.personName === undefined ? undefined : cleanText(body.personName, 180);
    const email = body.email === undefined ? undefined : (body.email === null || body.email === "" ? null : cleanText(body.email, 254)?.toLowerCase());
    const taxId = body.taxId === undefined ? undefined : normalizeTaxId(body.taxId);
    const status = body.status;
    const supportReason = cleanText(body.supportReason ?? body.reason, 500);
    if (displayName === null || personName === null) return reply.code(400).send({ error: "Nome inválido." });
    if (email && !validEmail(email)) return reply.code(400).send({ error: "E-mail inválido." });
    if (taxId === undefined && body.taxId !== undefined) return reply.code(400).send({ error: "CPF/CNPJ deve conter 11 ou 14 dígitos." });
    if (status !== undefined && !RECORD_STATUSES.has(status)) return reply.code(400).send({ error: "Status inválido." });
    if ([displayName, personName, email, taxId, status].every(value => value === undefined))
      return reply.code(400).send({ error: "Nenhum campo válido para atualizar." });

    const currentResult = await pool.query(
      `select p.display_name, p.email, p.tax_id,
              p.metadata->>'personName' as person_name,
              p.metadata->>'phone' as phone,
              coalesce(r.pix_key, p.metadata->>'pixKey') as pix_key,
              coalesce(r.pix_key_type, p.metadata->>'pixKeyType') as pix_key_type,
              r.external_recipient_id, r.recipient_data_locked_at
         from public.zp_participants p
         left join public.zp_provider_recipients r
           on r.participant_id = p.id and r.provider_code = 'z2pay'
        where p.id = $1`, [id]);
    if (!currentResult.rowCount) return reply.code(404).send({ error: "Participante não encontrado." });
    const current = currentResult.rows[0];
    const locked = Boolean(current.external_recipient_id);
    const changed = locked ? changedRecipientFields(
      { document: current.tax_id,
        recipientName: current.person_name ?? current.display_name,
        email: current.email, phone: current.phone,
        pixKey: current.pix_key, pixKeyType: current.pix_key_type },
      { document: taxId,
        recipientName: personName ?? displayName,
        email }) : [];
    // Depois do envio/aprovação, dado do recebedor só muda via
    // suporte/admin com motivo — e a prova de KYC cai até novo sync.
    if (changed.length && (!supportReason || supportReason.length < 10))
      return reply.code(409).send({
        error: "Dados do recebedor travados após o envio à Z2PAY/aprovação. Informe supportReason (motivo do suporte) para alterar com auditoria.",
        code: "recipient_data_locked", fields: changed });

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (changed.length)
        await client.query("select set_config('zailom.support_recipient_update','on',true)");
      const result = await client.query(
        `update public.zp_participants
            set display_name = coalesce($2, display_name),
                email = case when $3::boolean then $4 else email end,
                tax_id = case when $5::boolean then $6 else tax_id end,
                status = coalesce($7, status),
                metadata = (coalesce(metadata,'{}'::jsonb)
                  - 'kycSimulation' - 'kycSimulationStatus' - 'kycSimulationAt')
                  || case when $8::boolean then jsonb_build_object('personName',$9::text) else '{}'::jsonb end,
                kyc_status = case when $10::boolean then 'pending'::public.zp_kyc_status else kyc_status end,
                updated_at = now()
          where id = $1
          returning id, organization_id, participant_type, display_name, email, tax_id, metadata->>'personName' as person_name, kyc_status, status, updated_at`,
        [id, displayName ?? null, body.email !== undefined, email ?? null,
         body.taxId !== undefined, taxId ?? null, status ?? null,
         body.personName !== undefined, personName ?? null, changed.length > 0]);
      if (changed.length) {
        await client.query(
          `update public.zp_provider_recipients
              set kyc_status = 'pending', onboarding_status = 'pending',
                  kyc_verified_at = null, kyc_verification_source = null,
                  kyc_environment = null, updated_at = now()
            where participant_id = $1 and provider_code = 'z2pay'`, [id]);
        await client.query(
          `insert into public.zp_recipient_audit_events
             (participant_id, actor_type, actor_id, action, fields, reason)
           values ($1,'admin',$2,'recipient_data_support_update',$3::text[],$4)`,
          [id, user.id, changed, supportReason]);
      }
      await audit(client, user.id,
        changed.length ? "participant_recipient_data_support_updated" : "participant_updated",
        { participantId: id, fields: changed.length ? changed : Object.keys(body),
          ...(changed.length ? { supportReason } : {}) });
      await client.query("COMMIT");
      return { participant: result.rows[0],
               recipientDataLocked: locked,
               ...(changed.length ? { kycProofInvalidated: true } : {}) };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if (String(error.message ?? "").includes("recipient_data_locked"))
        return reply.code(409).send({
          error: "Dados do recebedor travados após o envio à Z2PAY/aprovação. Informe supportReason (motivo do suporte) para alterar com auditoria.",
          code: "recipient_data_locked", fields: changed });
      throw error;
    } finally {
      client.release();
    }
  });

  app.get("/api/v1/admin/provider-recipients", async (request, reply) => {
    if (!await requireAdmin(pool, request, reply)) return;
    const result = await pool.query(
      `select r.id, r.participant_id, p.display_name as participant_name,
              r.provider_code, r.external_recipient_id, r.onboarding_status,
              r.kyc_status, r.provider_status, r.kyc_verified_at,
              r.kyc_verification_source, r.kyc_environment,
              r.recipient_data_locked_at, r.holder_verification_status,
              r.last_synced_at, r.created_at, r.updated_at
         from public.zp_provider_recipients r
         join public.zp_participants p on p.id = r.participant_id
        order by r.created_at desc
        limit 250`,
    );
    return { recipients: result.rows };
  });

  // Correção de suporte do vínculo externo. Status de KYC/onboarding,
  // link KYC e titularidade NÃO são editáveis à mão: quem decide é a
  // Z2PAY (webhook/sync). Vincular ID externo manualmente nasce
  // pendente, sem prova, até o sync provar "active".
  app.put("/api/v1/admin/participants/:id/provider-recipient", async (request, reply) => {
    const user = await requireAdmin(pool, request, reply);
    if (!user) return;
    const { id } = request.params;
    const body = request.body ?? {};
    if (["kycStatus", "onboardingStatus", "kycUrl", "kycUrlExpiresAt",
         "holderVerificationStatus"].some((field) => body[field] !== undefined))
      return reply.code(400).send({
        error: "Status de KYC/onboarding, link de verificação e titularidade não são editáveis: o link é gerado automaticamente e a aprovação só vem de webhook/sincronização da Z2PAY provando cadastro ativo.",
        code: "recipient_status_readonly" });
    const providerCode = cleanText(body.providerCode, 60)?.toLowerCase();
    const externalRecipientId = cleanText(body.externalRecipientId, 180);
    const supportReason = cleanText(body.supportReason ?? body.reason, 500);
    if (!UUID_RE.test(id)) return reply.code(400).send({ error: "ID do participante inválido." });
    if (!providerCode || !/^[a-z0-9_-]{2,60}$/.test(providerCode)) return reply.code(400).send({ error: "providerCode inválido." });
    if (providerCode !== "z2pay")
      return reply.code(400).send({
        error: "Provedor genérico não aprova KYC nem recebe vínculo manual. O recebedor é criado na Z2PAY pelo fluxo automático.",
        code: "recipient_provider_not_supported" });
    if (externalRecipientId && !externalRecipientId.startsWith("rec_"))
      return reply.code(400).send({ error: "ID externo de recebedor Z2PAY inválido.", code: "external_recipient_id_invalid" });
    if (!supportReason || supportReason.length < 10)
      return reply.code(409).send({
        error: "Correção manual de vínculo exige supportReason (motivo do suporte) e fica auditada.",
        code: "support_reason_required" });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const participant = await client.query("select id from public.zp_participants where id = $1 for share", [id]);
      if (!participant.rowCount) {
        await client.query("ROLLBACK");
        return reply.code(404).send({ error: "Participante não encontrado." });
      }
      const result = await client.query(
        `insert into public.zp_provider_recipients
          (participant_id, provider_code, external_recipient_id, onboarding_status, kyc_status,
           recipient_data_locked_at, last_synced_at)
         values ($1, $2, $3, 'pending', 'pending',
           case when $3::text is null then null else now() end, null)
         on conflict (participant_id, provider_code) do update
           set external_recipient_id = excluded.external_recipient_id,
               onboarding_status = 'pending',
               kyc_status = 'pending',
               kyc_verified_at = null,
               kyc_verification_source = null,
               kyc_environment = null,
               recipient_data_locked_at = coalesce(
                 zp_provider_recipients.recipient_data_locked_at,
                 excluded.recipient_data_locked_at),
               last_synced_at = null,
               updated_at = now()
         returning id, participant_id, provider_code, external_recipient_id,
           onboarding_status, kyc_status, provider_status, kyc_verified_at,
           kyc_verification_source, kyc_environment, recipient_data_locked_at,
           last_synced_at, updated_at`,
        [id, providerCode, externalRecipientId],
      );
      await client.query(
        "update public.zp_participants set kyc_status='pending', updated_at=now() where id=$1", [id]);
      await client.query(
        `insert into public.zp_recipient_audit_events
           (participant_id, actor_type, actor_id, action, fields, reason)
         values ($1,'admin',$2,'provider_recipient_support_update',$3::text[],$4)`,
        [id, user.id, ["externalRecipientId"], supportReason]);
      await audit(client, user.id, "provider_recipient_support_updated",
        { participantId: id, providerCode, recipientRecordId: result.rows[0].id, supportReason });
      await client.query("COMMIT");
      return { recipient: result.rows[0], kycProofInvalidated: true };
    } catch (error) {
      await client.query("ROLLBACK");
      if (error.code === "23505") return reply.code(409).send({ error: "Este identificador externo já está vinculado a outro participante neste provedor." });
      throw error;
    } finally {
      client.release();
    }
  });
}
