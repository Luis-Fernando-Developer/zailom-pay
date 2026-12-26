import { createHash } from "node:crypto";
import { getCurrentUser } from "./auth.js";
import { authenticateProductApiKey } from "./integrations.js";
import { z2payRequest } from "./providers/z2pay.js";
import {
  changedRecipientFields, isRecipientKycApproved, kycApprovalView, normalizeRecipientPixKey,
  recipientEnvironmentAllowed,
} from "./z2pay-core.js";
import { recipientProofOf, syncRecipientFromProvider } from "./recipients-balance.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const clean = (v, max=180) => typeof v === "string" && v.trim() ? v.trim().slice(0,max) : null;
const emailOk = v => typeof v === "string" && v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const digits = v => typeof v === "string" ? v.replace(/\D/g,"") : "";
async function requireAdmin(pool,request,reply){
  const user=await getCurrentUser(pool,request);
  if(!user){reply.code(401).send({error:"Autenticação necessária."});return null;}
  if(!["superadmin","admin"].includes(user.role)){reply.code(403).send({error:"Permissão insuficiente."});return null;}
  return user;
}
const SENSITIVE_PROVIDER_KEY = /document|tax.?id|cpf|cnpj|e.?mail|name|phone|mobile|address|birth|account|bank|pix|holder|password|token|secret/i;
function sanitizeProviderText(value) {
  return String(value ?? "")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[EMAIL_REDACTED]")
    .replace(/\b(?:\\d[ .-]?){11,14}\b/g, "[DOCUMENT_REDACTED]")
    .slice(0, 1200);
}
function providerMessage(error) {
  const issues = error?.details?.error?.issues;
  const issueMessage = Array.isArray(issues) ? issues.find(item => typeof item?.message === "string")?.message : null;
  const message = issueMessage ?? error?.details?.error?.message ?? error?.details?.message ?? error?.message;
  return typeof message === "string" ? message : "Falha de validação retornada pela Z2PAY.";
}
function sanitizeProviderDetails(value, key = "", depth = 0) {
  if (SENSITIVE_PROVIDER_KEY.test(key)) return "[REDACTED]";
  if (value == null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return sanitizeProviderText(value);
  if (depth >= 5) return "[TRUNCATED]";
  if (Array.isArray(value)) return value.slice(0, 20).map(item => sanitizeProviderDetails(item, "", depth + 1));
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value).slice(0, 40).map(([childKey, childValue]) =>
      [childKey, sanitizeProviderDetails(childValue, childKey, depth + 1)]));
  }
  return String(value).slice(0, 200);
}

// Erro do provedor/config vira causa específica e segura para a tela do
// produto (sem dado pessoal): config ausente, credencial recusada,
// recebedor inexistente neste ambiente ou HTTP do provedor. Antes tudo
// caía em 5xx genérico e o Booking mascarava como "não processou".
export function providerSyncError(error, action = "sync") {
  const code = String(error?.code ?? "");
  const status = Number(error?.status ?? 0);
  if (code === "Z2PAY_DISABLED" || code === "Z2PAY_NOT_CONFIGURED")
    return { http: 503, code: "z2pay_not_configured", message: "A integração com a Z2PAY está desligada ou sem configuração no servidor do Zailom Pay (Z2PAY_ENABLED, Z2PAY_API_KEY e Z2PAY_API_BASE_URL). Confira a stack do Pay e tente novamente." };
  if (status === 401 || status === 403)
    return { http: 502, code: "z2pay_auth_failed", message: "A Z2PAY recusou a credencial configurada no Zailom Pay (HTTP " + status + "). Confira Z2PAY_API_KEY e se ela é do mesmo ambiente da Z2PAY_API_BASE_URL (sandbox com sandbox, produção com produção)." };
  if (code === "Z2PAY_KYC_LINK_INVALID_RESPONSE")
    return { http: 502, code: "z2pay_kyc_link_failed", message: "A Z2PAY respondeu sem um link de verificação válido. Tente novamente; se persistir, confira o log do container do Pay." };
  if (status === 404)
    return { http: 409, code: "recipient_not_found_at_provider", message: "Este recebedor não existe na Z2PAY neste ambiente (pode ter sido criado em outro ambiente ou nunca criado). Atualize o cadastro para criar o recebedor neste ambiente e abrir a verificação." };
  return { http: 502, code: action === "kyc_link" ? "z2pay_kyc_link_failed" : "z2pay_sync_failed", message: status ? "A Z2PAY respondeu HTTP " + status + " ao " + (action === "kyc_link" ? "gerar o link de verificação" : "sincronizar o status") + ". Tente novamente em instantes; se persistir, confira o log do container do Pay." : "Não foi possível falar com a Z2PAY agora (rede ou tempo esgotado). Tente novamente em instantes." };
}

const safeError=e=>({
  code:e.code??"Z2PAY_REQUEST_FAILED",
  message:e.status?"Z2PAY respondeu HTTP "+e.status+".":"Não foi possível confirmar a operação na Z2PAY."
});


const documentHash = document => createHash("sha256").update(document).digest("hex").slice(0, 16);

async function findReusableProviderRecipient(db, document, excludeParticipantId = null, environment = null) {
  const result = await db.query(
    `select r.external_recipient_id, r.onboarding_status, r.kyc_status,
            r.provider_status, r.pix_key_type, r.pix_key,
            r.kyc_verified_at, r.kyc_verification_source, r.kyc_environment,
            r.recipient_data_locked_at,
            coalesce(r.contract_signature_required,false) as contract_signature_required
       from public.zp_participants p
       join public.zp_provider_recipients r
         on r.participant_id = p.id and r.provider_code = 'z2pay'
      where p.tax_id = $1 and r.external_recipient_id is not null
        and ($2::uuid is null or p.id <> $2)
        -- Mesmo titular, mesmo ambiente: recebedor de sandbox nunca
        -- reaproveita como aprovado em produção (nem o contrário).
        and ($3::text is null or r.kyc_environment is null
             or r.kyc_environment = $3)
      order by (r.kyc_status = 'approved' and r.provider_status = 'active'
                and r.kyc_verified_at is not null) desc, r.created_at asc
      limit 1`, [document, excludeParticipantId, environment]);
  return result.rows[0] ?? null;
}

async function linkReusableProviderRecipient(db, participantId, reusable, environment = null) {
  // Só herda "approved" com prova completa no mesmo ambiente; sem
  // prova herda o vínculo como pendente e o sync decide.
  const proof = recipientProofOf(reusable);
  const approved = isRecipientKycApproved(proof, environment);
  const kycStatus = approved ? "approved"
    : reusable.kyc_status === "approved" ? "pending" : reusable.kyc_status;
  const onboardingStatus = approved ? "approved"
    : reusable.onboarding_status === "approved" ? "pending" : reusable.onboarding_status;
  await db.query(
    `insert into public.zp_provider_recipients
       (participant_id,provider_code,external_recipient_id,onboarding_status,
        kyc_status,provider_status,pix_key_type,pix_key,
        contract_signature_required,kyc_verified_at,
        kyc_verification_source,kyc_environment,recipient_data_locked_at,
        last_synced_at)
     values($1,'z2pay',$2,$3,$4::public.zp_kyc_status,$5,$6,$7,$8,$9,$10,$11,
            coalesce($12::timestamptz,now()),now())
     on conflict(participant_id,provider_code) do update set
       external_recipient_id=excluded.external_recipient_id,
       onboarding_status=excluded.onboarding_status,
       kyc_status=excluded.kyc_status,
       provider_status=excluded.provider_status,
       pix_key_type=coalesce(zp_provider_recipients.pix_key_type,excluded.pix_key_type),
       pix_key=coalesce(zp_provider_recipients.pix_key,excluded.pix_key),
       contract_signature_required=excluded.contract_signature_required,
       kyc_verified_at=excluded.kyc_verified_at,
       kyc_verification_source=excluded.kyc_verification_source,
       kyc_environment=excluded.kyc_environment,
       recipient_data_locked_at=coalesce(
         zp_provider_recipients.recipient_data_locked_at,
         excluded.recipient_data_locked_at),
       last_synced_at=now(),updated_at=now()`,
    [participantId, reusable.external_recipient_id, onboardingStatus,
     kycStatus, reusable.provider_status, reusable.pix_key_type,
     reusable.pix_key, reusable.contract_signature_required === true,
     approved ? reusable.kyc_verified_at : null,
     approved ? reusable.kyc_verification_source : null,
     approved ? reusable.kyc_environment : null,
     reusable.recipient_data_locked_at ?? null]);
  await db.query(
    "update public.zp_participants set kyc_status=$2::public.zp_kyc_status,updated_at=now() where id=$1",
    [participantId, kycStatus]);
  return { approved };
}

/** Link KYC efêmero gerado automaticamente (nunca persistido). */
async function generateKycLink(productCode, participantId, externalRecipientId) {
  const response = await z2payRequest({
    method: "POST",
    path: "/recipients/" + encodeURIComponent(externalRecipientId) + "/kyc-link",
    idempotencyKey: "recipient:kyc-link:" + productCode + ":" + participantId + ":" + Date.now(),
  });
  const data = response.data?.data ?? response.data;
  const url = data?.kycUrl ?? data?.kyc_url ?? data?.url ?? data?.link;
  const expiresAt = data?.expiresAt ?? data?.expires_at ?? null;
  if (typeof url !== "string" || !url.startsWith("https://")) {
    const error = new Error("Resposta da Z2PAY não contém link KYC válido.");
    error.code = "Z2PAY_KYC_LINK_INVALID_RESPONSE";
    throw error;
  }
  return { kycUrl: url, kycUrlExpiresAt: typeof expiresAt === "string" && !Number.isNaN(Date.parse(expiresAt)) ? expiresAt : null };
}

async function processRecipientOperation(pool,operationId,log){
  const op=await pool.query("select o.id,o.idempotency_key,o.status,coalesce(o.request_payload->>'environment',pr.environment) as environment from public.zp_provider_operations o left join public.zp_products pr on pr.id=o.product_id where o.id=$1 and o.operation_type='recipient.create'",[operationId]);
  if(!op.rowCount||op.rows[0].status==="succeeded")return;
  const pResult=await pool.query("select p.id,p.display_name,p.email,p.tax_id,coalesce(nullif(p.metadata->>'personName',''),p.display_name) as recipient_name,p.metadata->>'pixKey' as pix_key,p.metadata->>'pixKeyType' as pix_key_type,p.metadata->>'phone' as phone from public.zp_participants p where p.id=(select nullif(request_payload->>'participantId','')::uuid from public.zp_provider_operations where id=$1)",[operationId]);
  if(!pResult.rowCount)throw new Error("Participante vinculado não encontrado.");
  const p=pResult.rows[0],document=digits(p.tax_id);
  if(!emailOk(p.email)||![11,14].includes(document.length))throw new Error("Participante precisa de e-mail e CPF/CNPJ válidos.");
  if(document.length===11 && (!p.recipient_name || /\b(empresa|comercio|comércio|industria|indústria|ltda|me|eireli|holding)\b/i.test(p.recipient_name))) {
    throw new Error("Para CPF, informe o nome civil do titular no campo personName.");
  }
  const lockClient=await pool.connect();
  try{
    await lockClient.query("select pg_advisory_lock(hashtext($1))",["recipient-participant:"+p.id]);
    await lockClient.query("select pg_advisory_lock(hashtext($1))",["recipient-document:"+document]);
    const environment=op.rows[0].environment??null;
    const reusable=await findReusableProviderRecipient(lockClient,document,p.id,environment);
    if(reusable){
      await linkReusableProviderRecipient(lockClient,p.id,reusable,environment);
      // Reaproveitar não aprova: o sync prova (ou não) no ambiente.
      await syncRecipientFromProvider(pool,p.id,reusable.external_recipient_id).catch(()=>null);
      await lockClient.query("update public.zp_provider_operations set status='succeeded',external_resource_id=$2,response_payload=$3::jsonb,error_code=null,error_message=null,next_attempt_at=null,completed_at=now(),updated_at=now() where id=$1",[operationId,reusable.external_recipient_id,JSON.stringify({id:reusable.external_recipient_id,reused:true})]);
      return;
    }
    const createBody={name:p.recipient_name,email:p.email,document,type:document.length===11?"individual":"company"};
    if(p.phone)createBody.phone=p.phone;
    if(p.pix_key&&p.pix_key_type){createBody.pixKey=p.pix_key;createBody.pixKeyType=p.pix_key_type;}
    const response=await z2payRequest({method:"POST",path:"/recipients",idempotencyKey:op.rows[0].idempotency_key,body:createBody});
    const recipient=response.data?.data??response.data;
    if(typeof recipient?.id!=="string"||!recipient.id.startsWith("rec_"))throw new Error("Resposta da Z2PAY sem ID de recebedor válido.");
    // Criar/atualizar na Z2PAY não aprova: nasce pendente e travado;
    // só o sync (GET) provando active/documentação aprova.
    await pool.query("insert into public.zp_provider_recipients(participant_id,provider_code,external_recipient_id,onboarding_status,kyc_status,provider_status,pix_key_type,pix_key,contract_signature_required,recipient_data_locked_at,last_synced_at) values($1,'z2pay',$2,'pending','pending',$3,$4,$5,$6,now(),now()) on conflict(participant_id,provider_code) do update set external_recipient_id=excluded.external_recipient_id,onboarding_status='pending',kyc_status='pending',provider_status=excluded.provider_status,pix_key_type=coalesce(excluded.pix_key_type,zp_provider_recipients.pix_key_type),pix_key=coalesce(excluded.pix_key,zp_provider_recipients.pix_key),contract_signature_required=excluded.contract_signature_required,kyc_verified_at=null,kyc_verification_source=null,kyc_environment=null,recipient_data_locked_at=coalesce(zp_provider_recipients.recipient_data_locked_at,now()),last_synced_at=now(),updated_at=now()",[p.id,recipient.id,recipient.status??null,recipient.pixKeyType??p.pix_key_type??null,recipient.pixKey??p.pix_key??null,recipient.contract?.signatureRequired===true]);
    await pool.query("update public.zp_participants set kyc_status='pending',updated_at=now() where id=$1",[p.id]);
    await syncRecipientFromProvider(pool,p.id,recipient.id).catch(()=>null);
    await pool.query("update public.zp_provider_operations set status='succeeded',external_resource_id=$2,response_payload=$3::jsonb,error_code=null,error_message=null,next_attempt_at=null,completed_at=now(),updated_at=now() where id=$1",[operationId,recipient.id,JSON.stringify({id:recipient.id,status:recipient.status??null})]);
  }catch(error){
    const info=safeError(error),attempt=Number((await pool.query("select attempts from public.zp_provider_operations where id=$1",[operationId])).rows[0]?.attempts??1);
    const delay=Math.min(60,Math.max(1,2**Math.min(attempt,6)));
    const diagnosticPayload = {
      httpStatus: error.status ?? null,
      providerCode: info.code,
      providerMessage: sanitizeProviderText(providerMessage(error)),
      details: sanitizeProviderDetails(error.details ?? null)
    };
    await pool.query("update public.zp_provider_operations set status=$2,error_code=$3,error_message=$4,response_payload=$5::jsonb,next_attempt_at=case when $6::boolean then now()+($7::text||' minutes')::interval else null end,updated_at=now() where id=$1",[operationId,error.status?"failed":"unknown",info.code,info.message,JSON.stringify(diagnosticPayload),attempt<12,delay]);
    log?.warn({operationId,code:info.code,status:error.status??null,providerDetails:diagnosticPayload},"Recipient creation will be retried");
    throw error;
  }finally{
    await lockClient.query("select pg_advisory_unlock(hashtext($1))",["recipient-document:"+document]).catch(()=>{});
    await lockClient.query("select pg_advisory_unlock(hashtext($1))",["recipient-participant:"+p.id]).catch(()=>{});
    lockClient.release();
  }
}

export async function registerProductRecipientRoutes(app,pool){
  app.post("/api/v1/recipients",async(request,reply)=>{
    const product=await authenticateProductApiKey(pool,request,reply,"recipients:write");if(!product)return;
    if(!["booking","flow","orbit"].includes(product.code))return reply.code(403).send({error:"Produto não habilitado para cadastrar recebedores."});
    if(!recipientEnvironmentAllowed(product.environment,process.env))return reply.code(409).send({error:"Onboarding de recebedor indisponível neste ambiente. Sandbox exige Z2PAY_ENVIRONMENT=sandbox; produção exige Z2PAY_ENVIRONMENT=production e provider z2pay."});
    const b=request.body??{},externalId=clean(b.externalOrganizationId,180);
    const legalName=clean(b.legalName,180),tradeName=clean(b.tradeName,180);
    const displayName=clean(b.displayName??tradeName??legalName,180),email=clean(b.email,254)?.toLowerCase();
    const document=digits(b.taxId),externalUserId=clean(b.externalUserId??externalId,180);
    const explicitPersonName=clean(b.personName??b.person_name??b.ownerName??b.owner_name??b.recipientName??b.recipient_name??b.fullName??b.full_name??b.holderName??b.holder_name??b.name,180);
    // Backward compatibility: some integrations send the titular's civil name
    // in displayName. Accept it only when it looks like a person's full name;
    // never forward a company/trade name to Z2PAY for a CPF.
    const displayNameLooksPersonal = value => {
      if (typeof value !== "string") return false;
      const normalized=value.trim().replace(/\s+/g," ");
      const words=normalized.split(" ");
      return words.length>=2 &&
        !/\b(empresa|comercio|comércio|industria|indústria|ltda|me|eireli|holding|servicos|serviços|grupo|clinica|clínica|associacao|associação)\b/i.test(normalized) &&
        !/\b(s\/?a|s\/s|epp|mei)\.?$/i.test(normalized) &&
        words.every(word=>/^[\p{L}'’-]+$/u.test(word));
    };
    const personName=explicitPersonName??(document.length===11&&displayNameLooksPersonal(displayName)?displayName:null);
    const pixKeyRaw=clean(b.pixKey??b.pix_key,200);
    const pixKeyTypeInput=clean(b.pixKeyType??b.pix_key_type,20)?.toLowerCase()??null;
    if(pixKeyTypeInput&&!["cpf","cnpj","email","phone","random"].includes(pixKeyTypeInput))return reply.code(400).send({error:"pixKeyType inválido. Use cpf, cnpj, email, phone ou random."});
    let pixKey=null,pixKeyTypeRaw=null;
    if(pixKeyRaw){
      try{
        ({pixKey,pixKeyType:pixKeyTypeRaw}=normalizeRecipientPixKey({document,pixKey:pixKeyRaw,pixKeyType:pixKeyTypeInput}));
      }catch(error){
        return reply.code(error.status??400).send({error:error.message,code:error.code??"pix_key_invalid"});
      }
    }
    const phone=clean(b.phone,30);
    const recipientName=document.length===11?(personName??null):displayName;
    if(!externalId||!displayName||!emailOk(email)||![11,14].includes(document.length))return reply.code(400).send({error:"Informe externalOrganizationId, nome, e-mail e CPF/CNPJ válidos."});
    if(document.length===11&&!personName)return reply.code(400).send({error:"Para recebedor pessoa física (CPF), envie personName com o nome civil completo do titular. displayName/legalName são dados da empresa."});
    const client=await pool.connect();let participantId,operationId,reusable=null,documentChanged=false;
    try{
      await client.query("begin");
      await client.query("select pg_advisory_xact_lock(hashtext($1))",[product.code+":"+externalId]);
      const link=await client.query("select organization_id,participant_id from public.zp_product_organization_links where product_id=$1 and external_organization_id=$2 for update",[product.id,externalId]);
      if(link.rowCount){
        participantId=link.rows[0].participant_id;
        await client.query("select pg_advisory_xact_lock(hashtext($1))",["recipient-participant:"+participantId]);
      }
      await client.query("select pg_advisory_xact_lock(hashtext($1))",["recipient-document:"+document]);
      // Um documento = um titular: a organizacao canonica e a que ja
      // guarda esse CPF/CNPJ, mesmo criada por outro papel (empresa,
      // socio ou autonomo). Corrigir o documento move o participante
      // para ela em vez de colidir com o indice unico de tax_id.
      const canonical=await client.query("select id from public.zp_organizations where tax_id=$1 for update",[document]);
      let organizationId=canonical.rows[0]?.id??null;
      const metadata=JSON.stringify({...(personName?{personName}:{}),...(pixKey?{pixKey,pixKeyType:pixKeyTypeRaw}:{}),...(phone?{phone}:{})});
      if(link.rowCount){
        const current=(await client.query(
          `select p.tax_id,p.organization_id,p.display_name,p.email,
                  p.metadata->>'personName' as person_name,
                  p.metadata->>'phone' as phone,
                  coalesce(r.pix_key,p.metadata->>'pixKey') as pix_key,
                  coalesce(r.pix_key_type,p.metadata->>'pixKeyType') as pix_key_type,
                  r.external_recipient_id,r.recipient_data_locked_at,
                  coalesce(r.kyc_status,p.kyc_status)::text as kyc_status,r.provider_status
             from public.zp_participants p
             left join public.zp_provider_recipients r
               on r.participant_id=p.id and r.provider_code='z2pay'
            where p.id=$1 for update of p`,[participantId])).rows[0];
        documentChanged=digits(current?.tax_id)!==document;
        // Enviado à Z2PAY/aprovado: dados travados. Reenvio igual é
        // idempotente; mudança só via suporte/admin auditado.
        if(current?.external_recipient_id){
          const changed=changedRecipientFields(
            {document:current.tax_id,
             recipientName:current.person_name??current.display_name,
             email:current.email,phone:current.phone,
             pixKey:current.pix_key,pixKeyType:current.pix_key_type},
            {document,recipientName,email,
             phone:phone??undefined,
             pixKey:pixKey??undefined,
             pixKeyType:pixKey?pixKeyTypeRaw:undefined});
          if(changed.length){
            await client.query("rollback");
            await pool.query(
              "insert into public.zp_recipient_audit_events(participant_id,actor_type,product_code,action,fields) values($1,'product',$2,'recipient_data_change_blocked',$3::text[])",
              [participantId,product.code,changed]).catch(()=>null);
            return reply.code(409).send({
              error:"Dados do recebedor travados após o envio à Z2PAY/aprovação. A alteração precisa ser feita pelo suporte, com auditoria.",
              code:"recipient_data_locked",fields:changed});
          }
        }
        if(!organizationId){
          const shared=await client.query(
            `select count(*)::int as participants,
                    count(distinct tax_id)::int as documents
               from public.zp_participants where organization_id=$1`,
            [link.rows[0].organization_id]);
          if(shared.rows[0].participants<=1&&shared.rows[0].documents<=1){
            organizationId=link.rows[0].organization_id;
            await client.query("update public.zp_organizations set tax_id=$2,updated_at=now() where id=$1",[organizationId,document]);
          }else{
            const org=await client.query("insert into public.zp_organizations(legal_name,trade_name,tax_id) values($1,$2,$3) returning id",[legalName??displayName,tradeName??displayName,document]);
            organizationId=org.rows[0].id;
          }
        }
        await client.query("update public.zp_organizations set legal_name=coalesce($2,legal_name),trade_name=coalesce($3,trade_name),updated_at=now() where id=$1",[organizationId,legalName,tradeName]);
        await client.query("update public.zp_product_organization_links set organization_id=$2,updated_at=now() where product_id=$1 and external_organization_id=$3",[product.id,organizationId,externalId]);
        const locked=Boolean(current?.external_recipient_id);
        await client.query("update public.zp_participants set organization_id=$2,display_name=$3,email=$4,tax_id=$5,external_user_id=$6,participant_type=$7,metadata=coalesce(metadata,'{}'::jsonb)||$8::jsonb,updated_at=now() where id=$1",[participantId,organizationId,locked?current.display_name:recipientName,locked?current.email:email,locked?current.tax_id:document,externalUserId,document.length===11?"individual":"company",locked?"{}":metadata]);
      }else{
        if(!organizationId){
          const org=await client.query("insert into public.zp_organizations(legal_name,trade_name,tax_id) values($1,$2,$3) returning id",[legalName??displayName,tradeName??displayName,document]);
          organizationId=org.rows[0].id;
        }
        const part=await client.query("insert into public.zp_participants(organization_id,external_user_id,participant_type,display_name,email,tax_id,metadata) values($1,$2,$3,$4,$5,$6,$7::jsonb) returning id",[organizationId,externalUserId,document.length===11?"individual":"company",recipientName,email,document,metadata]);
        participantId=part.rows[0].id;
        await client.query("insert into public.zp_product_organization_links(product_id,external_organization_id,organization_id,participant_id) values($1,$2,$3,$4)",[product.id,externalId,organizationId,participantId]);
      }
      // Mesmo titular em outro papel ja tem recebedor na Z2PAY:
      // reaproveita o vinculo/KYC, mantendo participante e saldo
      // separados por papel.
      const own=await client.query("select external_recipient_id from public.zp_provider_recipients where participant_id=$1 and provider_code='z2pay'",[participantId]);
      if(!own.rows[0]?.external_recipient_id){
        reusable=await findReusableProviderRecipient(client,document,participantId,product.environment);
        if(reusable)await linkReusableProviderRecipient(client,participantId,reusable,product.environment);
      }
      const idempotencyKey="recipient:create:"+product.code+":"+externalId+":"+documentHash(document);
      const forceQueue=!reusable&&!own.rows[0]?.external_recipient_id;
      const op=await client.query(
        `insert into public.zp_provider_operations
           (provider_code,product_id,organization_id,operation_type,idempotency_key,status,request_payload,external_resource_id,next_attempt_at,completed_at)
         values('z2pay',$1,$2,'recipient.create',$3,$5,$4::jsonb,$6,case when $5='queued' then now() else null end,case when $5='succeeded' then now() else null end)
         on conflict(provider_code,idempotency_key) do update set
           organization_id=excluded.organization_id,
           request_payload=excluded.request_payload,
           status=case when $5='succeeded' then 'succeeded'
                       when $7 and zp_provider_operations.status='succeeded' then 'queued'
                       when zp_provider_operations.status in ('failed','unknown') then 'queued'
                       else zp_provider_operations.status end,
           external_resource_id=case when $5='succeeded' then excluded.external_resource_id
                                     when $7 then null
                                     else zp_provider_operations.external_resource_id end,
           attempts=case when $7 then 0 else zp_provider_operations.attempts end,
           error_code=case when $5='succeeded' or $7 then null else zp_provider_operations.error_code end,
           error_message=case when $5='succeeded' or $7 then null else zp_provider_operations.error_message end,
           next_attempt_at=case when $5='succeeded' then null
                                when $7 or zp_provider_operations.status in ('failed','unknown') then now()
                                else zp_provider_operations.next_attempt_at end,
           completed_at=case when $5='succeeded' then now()
                             when $7 then null
                             else zp_provider_operations.completed_at end,
           updated_at=now()
         returning id,status,external_resource_id`,
        [product.id,organizationId,idempotencyKey,JSON.stringify({participantId,environment:product.environment}),
         reusable?"succeeded":"queued",reusable?.external_recipient_id??null,forceQueue]);
      operationId=op.rows[0].id;await client.query("commit");
    }catch(error){
      await client.query("rollback").catch(()=>{});
      if(error.code==="23505")return reply.code(409).send({error:"Não foi possível vincular este CPF/CNPJ agora. Atualize o status e tente novamente.",code:"recipient_document_conflict"});
      throw error;
    }finally{client.release();}
    let created=false;
    try{
      await pool.query("update public.zp_provider_operations set status='processing',attempts=attempts+1,last_attempt_at=now(),updated_at=now() where id=$1 and status<>'succeeded'",[operationId]);
      await processRecipientOperation(pool,operationId,request.log);created=true;
    }catch{}
    let pixUpdateBlocked=false;
    if(pixKey){
      const linkedPix=await pool.query("select external_recipient_id,pix_key,recipient_data_locked_at from public.zp_provider_recipients where participant_id=$1 and provider_code='z2pay'",[participantId]);
      if(linkedPix.rowCount&&linkedPix.rows[0].external_recipient_id&&linkedPix.rows[0].pix_key!==pixKey){
        if(linkedPix.rows[0].recipient_data_locked_at&&linkedPix.rows[0].pix_key){
          // Chave de recebedor enviado/aprovado é dado travado, mesmo
          // vindo por outro papel do mesmo titular.
          pixUpdateBlocked=true;
        }else{
          try{
            await z2payRequest({method:"PATCH",path:"/recipients/"+encodeURIComponent(linkedPix.rows[0].external_recipient_id),idempotencyKey:"recipient:pix:"+product.code+":"+participantId+":"+pixKey,body:{pixKeyType:pixKeyTypeRaw,pixKey}});
            await pool.query("update public.zp_provider_recipients set pix_key_type=$2,pix_key=$3,updated_at=now() where provider_code='z2pay' and external_recipient_id=(select external_recipient_id from public.zp_provider_recipients where participant_id=$1 and provider_code='z2pay')",[participantId,pixKeyTypeRaw,pixKey]);
            await syncRecipientFromProvider(pool,participantId,linkedPix.rows[0].external_recipient_id).catch(()=>null);
          }catch(error){request.log.warn({participantId,code:error.code??"unknown"},"Recipient PIX key update failed");}
        }
      }
    }
    if(reusable?.external_recipient_id)
      await syncRecipientFromProvider(pool,participantId,reusable.external_recipient_id).catch(()=>null);
    const row=(await pool.query("select p.id as participant_id,l.organization_id,r.external_recipient_id,coalesce(r.onboarding_status,'pending') onboarding_status,coalesce(r.kyc_status,'pending') kyc_status,r.provider_status,r.kyc_verified_at,r.kyc_verification_source,r.kyc_environment,r.recipient_data_locked_at,o.status registration_status,o.error_code from public.zp_product_organization_links l join public.zp_participants p on p.id=l.participant_id left join public.zp_provider_recipients r on r.participant_id=p.id and r.provider_code='z2pay' left join public.zp_provider_operations o on o.id=$3 where l.product_id=$1 and l.external_organization_id=$2",[product.id,externalId,operationId])).rows[0];
    const kycApproved=isRecipientKycApproved(recipientProofOf(row),product.environment);
    // Link KYC automático ao criar/atualizar: o Booking recebe pronto
    // na resposta, sem etapa manual de "gerar link".
    let kycLink=null,kycLinkError=null;
    if(row.external_recipient_id&&!kycApproved){
      try{kycLink=await generateKycLink(product.code,participantId,row.external_recipient_id);}
      catch(error){kycLinkError={code:providerSyncError(error,"kyc_link").code,message:providerSyncError(error,"kyc_link").message};}
    }
    return reply.code(created?201:202).send({
      recipient:{participantId:row.participant_id,externalOrganizationId:externalId,externalRecipientId:row.external_recipient_id,documentType:document.length===11?"individual":"company",onboardingStatus:row.onboarding_status,kycStatus:row.kyc_status,providerStatus:row.provider_status??null,kycApproved,...kycApprovalView(recipientProofOf(row),product.environment),kycVerifiedAt:row.kyc_verified_at??null,kycVerificationSource:row.kyc_verification_source??null,kycEnvironment:row.kyc_environment??null,recipientDataLocked:Boolean(row.recipient_data_locked_at),reusedSameHolder:Boolean(reusable),registrationStatus:row.registration_status,kycUrl:kycLink?.kycUrl??null,kycUrlExpiresAt:kycLink?.kycUrlExpiresAt??null,kycLinkRequired:Boolean(row.external_recipient_id&&!kycApproved)},
      kycUrl:kycLink?.kycUrl??null,kycUrlExpiresAt:kycLink?.kycUrlExpiresAt??null,
      kycLinkError,pixUpdateBlocked,
      retryScheduled:!created,errorCode:row.error_code??null});
  });


  async function ensureProviderRecipient(product,ref){
    const linked=await pool.query("select p.id as participant_id,r.external_recipient_id,p.tax_id,r.provider_status,coalesce(r.kyc_status,p.kyc_status)::text as kyc_status,r.kyc_verified_at,r.kyc_verification_source,r.kyc_environment,r.recipient_data_locked_at from public.zp_product_organization_links l join public.zp_participants p on p.id=l.participant_id left join public.zp_provider_recipients r on r.participant_id=l.participant_id and r.provider_code='z2pay' where l.product_id=$1 and (p.id::text=$2 or r.external_recipient_id=$2 or l.external_organization_id=$2) order by (p.id::text=$2) desc limit 1",[product.id,String(ref)]);
    if(!linked.rowCount)return null;
    const row=linked.rows[0];
    if(row.external_recipient_id)return row;
    const document=digits(row.tax_id);
    if(![11,14].includes(document.length))return row;
    const reusable=await findReusableProviderRecipient(pool,document,row.participant_id,product.environment);
    if(!reusable)return row;
    await linkReusableProviderRecipient(pool,row.participant_id,reusable,product.environment);
    await syncRecipientFromProvider(pool,row.participant_id,reusable.external_recipient_id).catch(()=>null);
    const refreshed=await pool.query("select p.id as participant_id,r.external_recipient_id,r.provider_status,coalesce(r.kyc_status,p.kyc_status)::text as kyc_status,r.kyc_verified_at,r.kyc_verification_source,r.kyc_environment,r.recipient_data_locked_at from public.zp_participants p join public.zp_provider_recipients r on r.participant_id=p.id and r.provider_code='z2pay' where p.id=$1",[row.participant_id]);
    return refreshed.rows[0]??row;
  }

  app.get("/api/v1/recipients/:participantId",async(request,reply)=>{
    const product=await authenticateProductApiKey(pool,request,reply,"recipients:read");if(!product)return;
    const id=request.params.participantId;
    const result=await pool.query("select p.id as participant_id,p.participant_type::text as document_type,l.external_organization_id,r.external_recipient_id,coalesce(r.onboarding_status,'pending') onboarding_status,coalesce(r.kyc_status,'pending') kyc_status,r.provider_status,r.kyc_verified_at,r.kyc_verification_source,r.kyc_environment,r.recipient_data_locked_at,coalesce(r.contract_signature_required,false) contract_signature_required,r.pix_key_type,(r.pix_key is not null) pix_key_registered,r.last_synced_at,o.status registration_status,o.error_code from public.zp_product_organization_links l join public.zp_participants p on p.id=l.participant_id left join public.zp_provider_recipients r on r.participant_id=p.id and r.provider_code='z2pay' left join lateral (select status,error_code from public.zp_provider_operations where operation_type='recipient.create' and request_payload->>'participantId'=p.id::text order by updated_at desc limit 1) o on true where l.product_id=$1 and (p.id::text=$2 or r.external_recipient_id=$2 or l.external_organization_id=$2) order by (p.id::text=$2) desc limit 1",[product.id,String(id)]);
    if(!result.rowCount)return reply.code(404).send({error:"Recebedor não encontrado para este produto.",code:"recipient_not_found"});
    const row=result.rows[0];
    const kycApproved=isRecipientKycApproved(recipientProofOf(row),product.environment);
    const view=kycApprovalView(recipientProofOf(row),product.environment);return {recipient:{...row,kyc_approved:kycApproved,kycApproved,...view,recipient_data_locked:Boolean(row.recipient_data_locked_at),kyc_link_required:view.kycLinkRequired}};
  });

  app.post("/api/v1/recipients/:participantId/kyc-link",async(request,reply)=>{
    const product=await authenticateProductApiKey(pool,request,reply,"recipients:write");if(!product)return;
    if(!recipientEnvironmentAllowed(product.environment,process.env))return reply.code(409).send({error:"Link KYC indisponível neste ambiente.",code:"kyc_link_environment_unavailable"});
    let linked;
    try{linked=await ensureProviderRecipient(product,request.params.participantId);}
    catch(error){request.log?.error({code:error.code??"unknown"},"ensureProviderRecipient failed (kyc-link)");return reply.code(502).send({error:"Não foi possível consultar o vínculo do recebedor no Zailom Pay agora. Tente novamente; se persistir, confira o log do container do Pay.",code:"recipient_lookup_failed"});}
    if(!linked)return reply.code(404).send({error:"Recebedor não encontrado para este produto.",code:"recipient_not_found"});
    if(!linked.external_recipient_id)return reply.code(409).send({error:"O cadastro ainda não foi criado na Z2PAY. Confira os dados do titular e atualize o cadastro antes de abrir a verificação.",code:"recipient_not_created"});
    if(isRecipientKycApproved(recipientProofOf(linked),product.environment))
      return {kycUrl:null,expiresAt:null,ephemeral:true,alreadyApproved:true,...kycApprovalView(recipientProofOf(linked),product.environment)};
    try{
      const link=await generateKycLink(product.code,linked.participant_id,linked.external_recipient_id);
      return {kycUrl:link.kycUrl,expiresAt:link.kycUrlExpiresAt,kycUrlExpiresAt:link.kycUrlExpiresAt,ephemeral:true};
    }catch(error){const mapped=providerSyncError(error,"kyc_link");request.log?.error({code:error.code??"unknown",status:error.status??null},"kyc-link provider failed");return reply.code(mapped.http).send({error:mapped.message,code:mapped.code});}
  });

  app.post("/api/v1/recipients/:participantId/sync",async(request,reply)=>{
    const product=await authenticateProductApiKey(pool,request,reply,"recipients:write");if(!product)return;
    if(!recipientEnvironmentAllowed(product.environment,process.env))return reply.code(409).send({error:"Sincronização de recebedor indisponível neste ambiente.",code:"recipient_sync_environment_unavailable"});
    let linked;
    try{linked=await ensureProviderRecipient(product,request.params.participantId);}
    catch(error){request.log?.error({code:error.code??"unknown"},"ensureProviderRecipient failed (sync)");return reply.code(502).send({error:"Não foi possível consultar o vínculo do recebedor no Zailom Pay agora. Tente novamente; se persistir, confira o log do container do Pay.",code:"recipient_lookup_failed"});}
    if(!linked)return reply.code(404).send({error:"Recebedor não encontrado para este produto.",code:"recipient_not_found"});
    if(!linked.external_recipient_id)return reply.code(409).send({error:"Cadastro ainda não criado na Z2PAY. Confira os dados do titular e atualize o cadastro.",code:"recipient_not_created"});
    try{
      const synced=await syncRecipientFromProvider(pool,linked.participant_id,linked.external_recipient_id);
      const kycApproved=synced.kycProof===true&&synced.kycEnvironment===product.environment;
      let kycLink=null,kycLinkError=null;
      if(!kycApproved){
        try{kycLink=await generateKycLink(product.code,linked.participant_id,linked.external_recipient_id);}
        catch(error){kycLinkError={code:providerSyncError(error,"kyc_link").code,message:providerSyncError(error,"kyc_link").message};}
      }
      const view={kycApproved,kycProof:kycApproved,kycEnvironment:synced.kycEnvironment??null,environment:product.environment,testApproval:kycApproved&&product.environment==="sandbox",simulation:false,kycLinkRequired:Boolean(!kycApproved)};return {synced:true,providerStatus:synced.providerStatus,mappedStatus:synced.kycStatus,...view,recipient:{participantId:linked.participant_id,externalRecipientId:linked.external_recipient_id,kycStatus:synced.kycStatus,...view,kycUrl:kycLink?.kycUrl??null},contractSignatureRequired:synced.contractSignatureRequired,kycUrl:kycLink?.kycUrl??null,kycUrlExpiresAt:kycLink?.kycUrlExpiresAt??null,kycLinkError};
    }catch(error){const mapped=providerSyncError(error,"sync");request.log?.error({code:error.code??"unknown",status:error.status??null},"recipient sync provider failed");return reply.code(mapped.http).send({error:mapped.message,code:mapped.code});}
  });
}

export function startRecipientRetryWorker(pool,log){
  let running=false;
  const tick=async()=>{
    if(running||process.env.Z2PAY_ENABLED!=="true"||!(process.env.Z2PAY_ENVIRONMENT==="sandbox"||(process.env.Z2PAY_ENVIRONMENT==="production"&&process.env.ZAILOM_PAY_CHARGE_PROVIDER==="z2pay")))return;
    running=true;
    try{
      const picked=await pool.query("with candidates as (select id from public.zp_provider_operations where provider_code='z2pay' and operation_type='recipient.create' and (status in ('queued','failed','unknown') or (status='processing' and updated_at<now()-interval '5 minutes')) and attempts<12 and coalesce(next_attempt_at,updated_at)<=now() order by coalesce(next_attempt_at,updated_at),created_at for update skip locked limit 5) update public.zp_provider_operations o set status='processing',attempts=o.attempts+1,last_attempt_at=now(),updated_at=now() from candidates c where o.id=c.id returning o.id");
      for(const row of picked.rows){try{await processRecipientOperation(pool,row.id,log);}catch(error){log?.warn({operationId:row.id,code:error.code??"unknown"},"Recipient retry failed");}}
    }catch(error){log?.error({err:error},"Recipient retry worker failed");}
    finally{running=false;}
  };
  const timer=setInterval(tick,15000);timer.unref?.();void tick();return ()=>clearInterval(timer);
}

export function startRecipientStatusSyncWorker(pool,log){
  let running=false;
  const tick=async()=>{
    if(running||process.env.Z2PAY_ENABLED!=="true"||!(process.env.Z2PAY_ENVIRONMENT==="sandbox"||(process.env.Z2PAY_ENVIRONMENT==="production"&&process.env.ZAILOM_PAY_CHARGE_PROVIDER==="z2pay")))return;
    running=true;
    try{
      const stale=await pool.query("select r.id,r.external_recipient_id,r.participant_id from public.zp_provider_recipients r where r.provider_code='z2pay' and r.external_recipient_id is not null and ((r.kyc_status::text=any($1::text[]) and (r.last_synced_at is null or r.last_synced_at<now()-interval '15 minutes')) or (r.kyc_status='approved' and (r.last_synced_at is null or r.last_synced_at<now()-interval '1 hour'))) order by r.last_synced_at nulls first limit 5",[["pending","under_review","action_required","rejected"]]);
      for(const recipient of stale.rows){
        try{
          await syncRecipientFromProvider(pool,recipient.participant_id,recipient.external_recipient_id);
        }catch(error){log?.warn({recipientId:recipient.id,code:error.code??"unknown"},"Recipient KYC synchronization failed");}
      }
    }catch(error){log?.error({err:error},"Recipient status sync worker failed");}
    finally{running=false;}
  };
  const timer=setInterval(tick,60000);timer.unref?.();void tick();return ()=>clearInterval(timer);
}