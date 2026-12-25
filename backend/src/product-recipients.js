import { createHash } from "node:crypto";
import { getCurrentUser } from "./auth.js";
import { authenticateProductApiKey } from "./integrations.js";
import { z2payRequest } from "./providers/z2pay.js";
import { mapRecipientStatus, normalizeRecipientPixKey, recipientEnvironmentAllowed } from "./z2pay-core.js";
import { syncRecipientFromProvider } from "./recipients-balance.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const clean = (v, max=180) => typeof v === "string" && v.trim() ? v.trim().slice(0,max) : null;
const emailOk = v => typeof v === "string" && v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const digits = v => typeof v === "string" ? v.replace(/\D/g,"") : "";
const mapStatus = mapRecipientStatus;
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
const safeError=e=>({
  code:e.code??"Z2PAY_REQUEST_FAILED",
  message:e.status?"Z2PAY respondeu HTTP "+e.status+".":"Não foi possível confirmar a operação na Z2PAY."
});


const documentHash = document => createHash("sha256").update(document).digest("hex").slice(0, 16);

async function findReusableProviderRecipient(db, document, excludeParticipantId = null) {
  const result = await db.query(
    `select r.external_recipient_id, r.onboarding_status, r.kyc_status,
            r.provider_status, r.pix_key_type, r.pix_key,
            coalesce(r.contract_signature_required,false) as contract_signature_required
       from public.zp_participants p
       join public.zp_provider_recipients r
         on r.participant_id = p.id and r.provider_code = 'z2pay'
      where p.tax_id = $1 and r.external_recipient_id is not null
        and ($2::uuid is null or p.id <> $2)
      order by (r.kyc_status = 'approved') desc, r.created_at asc
      limit 1`, [document, excludeParticipantId]);
  return result.rows[0] ?? null;
}

async function linkReusableProviderRecipient(db, participantId, reusable) {
  await db.query(
    `insert into public.zp_provider_recipients
       (participant_id,provider_code,external_recipient_id,onboarding_status,
        kyc_status,provider_status,pix_key_type,pix_key,
        contract_signature_required,last_synced_at)
     values($1,'z2pay',$2,$3,$4::public.zp_kyc_status,$5,$6,$7,$8,now())
     on conflict(participant_id,provider_code) do update set
       external_recipient_id=excluded.external_recipient_id,
       onboarding_status=excluded.onboarding_status,
       kyc_status=excluded.kyc_status,
       provider_status=excluded.provider_status,
       pix_key_type=coalesce(zp_provider_recipients.pix_key_type,excluded.pix_key_type),
       pix_key=coalesce(zp_provider_recipients.pix_key,excluded.pix_key),
       contract_signature_required=excluded.contract_signature_required,
       last_synced_at=now(),updated_at=now()`,
    [participantId, reusable.external_recipient_id, reusable.onboarding_status,
     reusable.kyc_status, reusable.provider_status, reusable.pix_key_type,
     reusable.pix_key, reusable.contract_signature_required === true]);
  await db.query(
    "update public.zp_participants set kyc_status=$2::public.zp_kyc_status,updated_at=now() where id=$1",
    [participantId, reusable.kyc_status]);
}

async function processRecipientOperation(pool,operationId,log){
  const op=await pool.query("select id,idempotency_key,status from public.zp_provider_operations where id=$1 and operation_type='recipient.create'",[operationId]);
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
    const reusable=await findReusableProviderRecipient(lockClient,document,p.id);
    if(reusable){
      await linkReusableProviderRecipient(lockClient,p.id,reusable);
      await lockClient.query("update public.zp_provider_operations set status='succeeded',external_resource_id=$2,response_payload=$3::jsonb,error_code=null,error_message=null,next_attempt_at=null,completed_at=now(),updated_at=now() where id=$1",[operationId,reusable.external_recipient_id,JSON.stringify({id:reusable.external_recipient_id,reused:true})]);
      return;
    }
    const createBody={name:p.recipient_name,email:p.email,document,type:document.length===11?"individual":"company"};
    if(p.phone)createBody.phone=p.phone;
    if(p.pix_key&&p.pix_key_type){createBody.pixKey=p.pix_key;createBody.pixKeyType=p.pix_key_type;}
    const response=await z2payRequest({method:"POST",path:"/recipients",idempotencyKey:op.rows[0].idempotency_key,body:createBody});
    const recipient=response.data?.data??response.data;
    if(typeof recipient?.id!=="string"||!recipient.id.startsWith("rec_"))throw new Error("Resposta da Z2PAY sem ID de recebedor válido.");
    const mappedStatus=mapStatus(recipient.status)??"pending";
    await pool.query("insert into public.zp_provider_recipients(participant_id,provider_code,external_recipient_id,onboarding_status,kyc_status,provider_status,pix_key_type,pix_key,contract_signature_required,last_synced_at) values($1,'z2pay',$2,$3,$3::public.zp_kyc_status,$4,$5,$6,$7,now()) on conflict(participant_id,provider_code) do update set external_recipient_id=excluded.external_recipient_id,onboarding_status=excluded.onboarding_status,kyc_status=excluded.kyc_status,provider_status=excluded.provider_status,pix_key_type=coalesce(excluded.pix_key_type,zp_provider_recipients.pix_key_type),pix_key=coalesce(excluded.pix_key,zp_provider_recipients.pix_key),contract_signature_required=excluded.contract_signature_required,last_synced_at=now(),updated_at=now()",[p.id,recipient.id,mappedStatus,recipient.status??null,recipient.pixKeyType??p.pix_key_type??null,recipient.pixKey??p.pix_key??null,recipient.contract?.signatureRequired===true]);
    await pool.query("update public.zp_participants set kyc_status=$2::public.zp_kyc_status,updated_at=now() where id=$1",[p.id,mappedStatus]);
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
    await pool.query("update public.zp_provider_operations set status=$2,error_code=$3,error_message=$4,response_payload=$5::jsonb,next_attempt_at=case when $6 then now()+($7::text||' minutes')::interval else null end,updated_at=now() where id=$1",[operationId,error.status?"failed":"unknown",info.code,info.message,JSON.stringify(diagnosticPayload),attempt<12,delay]);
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
          `select p.tax_id,p.organization_id,r.external_recipient_id,
                  coalesce(r.kyc_status,p.kyc_status)::text as kyc_status,r.provider_status
             from public.zp_participants p
             left join public.zp_provider_recipients r
               on r.participant_id=p.id and r.provider_code='z2pay'
            where p.id=$1 for update of p`,[participantId])).rows[0];
        documentChanged=digits(current?.tax_id)!==document;
        if(documentChanged&&current?.external_recipient_id){
          if(current.kyc_status==="approved"||current.provider_status==="active"){
            await client.query("rollback");
            return reply.code(409).send({error:"Este cadastro já foi aprovado com outro CPF/CNPJ. A troca de documento de recebedor aprovado precisa de novo cadastro e nova verificação.",code:"recipient_document_approved"});
          }
          // Documento errado antes da aprovacao: desvincula o recebedor
          // criado com ele e cadastra/reaproveita o do titular correto.
          await client.query("delete from public.zp_provider_recipients where participant_id=$1 and provider_code='z2pay'",[participantId]);
          await client.query("update public.zp_participants set kyc_status='pending' where id=$1",[participantId]);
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
        await client.query("update public.zp_participants set organization_id=$2,display_name=$3,email=$4,tax_id=$5,external_user_id=$6,participant_type=$7,metadata=coalesce(metadata,'{}'::jsonb)||$8::jsonb,updated_at=now() where id=$1",[participantId,organizationId,recipientName,email,document,externalUserId,document.length===11?"individual":"company",metadata]);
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
        reusable=await findReusableProviderRecipient(client,document,participantId);
        if(reusable)await linkReusableProviderRecipient(client,participantId,reusable);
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
        [product.id,organizationId,idempotencyKey,JSON.stringify({participantId}),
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
    if(pixKey){
      const linkedPix=await pool.query("select external_recipient_id,pix_key from public.zp_provider_recipients where participant_id=$1 and provider_code='z2pay'",[participantId]);
      if(linkedPix.rowCount&&linkedPix.rows[0].external_recipient_id&&linkedPix.rows[0].pix_key!==pixKey){
        try{
          await z2payRequest({method:"PATCH",path:"/recipients/"+encodeURIComponent(linkedPix.rows[0].external_recipient_id),idempotencyKey:"recipient:pix:"+product.code+":"+participantId+":"+pixKey,body:{pixKeyType:pixKeyTypeRaw,pixKey}});
          await pool.query("update public.zp_provider_recipients set pix_key_type=$2,pix_key=$3,updated_at=now() where provider_code='z2pay' and external_recipient_id=(select external_recipient_id from public.zp_provider_recipients where participant_id=$1 and provider_code='z2pay')",[participantId,pixKeyTypeRaw,pixKey]);
        }catch(error){request.log.warn({participantId,code:error.code??"unknown"},"Recipient PIX key update failed");}
      }
    }
    const row=(await pool.query("select p.id as participant_id,l.organization_id,r.external_recipient_id,coalesce(r.onboarding_status,'pending') onboarding_status,coalesce(r.kyc_status,'pending') kyc_status,o.status registration_status,o.error_code from public.zp_product_organization_links l join public.zp_participants p on p.id=l.participant_id left join public.zp_provider_recipients r on r.participant_id=p.id and r.provider_code='z2pay' left join public.zp_provider_operations o on o.id=$3 where l.product_id=$1 and l.external_organization_id=$2",[product.id,externalId,operationId])).rows[0];
    return reply.code(created?201:202).send({recipient:{participantId:row.participant_id,externalOrganizationId:externalId,externalRecipientId:row.external_recipient_id,documentType:document.length===11?"individual":"company",onboardingStatus:row.onboarding_status,kycStatus:row.kyc_status,registrationStatus:row.registration_status},retryScheduled:!created,errorCode:row.error_code??null});
  });


  async function ensureProviderRecipient(product,id){
    const linked=await pool.query("select r.external_recipient_id,p.tax_id from public.zp_product_organization_links l join public.zp_participants p on p.id=l.participant_id left join public.zp_provider_recipients r on r.participant_id=l.participant_id and r.provider_code='z2pay' where l.product_id=$1 and l.participant_id=$2",[product.id,id]);
    if(!linked.rowCount)return null;
    if(linked.rows[0].external_recipient_id)return linked.rows[0].external_recipient_id;
    const document=digits(linked.rows[0].tax_id);
    if(![11,14].includes(document.length))return null;
    const reusable=await findReusableProviderRecipient(pool,document,id);
    if(!reusable)return null;
    await linkReusableProviderRecipient(pool,id,reusable);
    return reusable.external_recipient_id;
  }

  app.get("/api/v1/recipients/:participantId",async(request,reply)=>{
    const product=await authenticateProductApiKey(pool,request,reply,"recipients:read");if(!product)return;
    const id=request.params.participantId;if(!UUID_RE.test(id))return reply.code(400).send({error:"Identificador inválido."});
    const result=await pool.query("select p.id as participant_id,p.participant_type::text as document_type,l.external_organization_id,r.external_recipient_id,coalesce(r.onboarding_status,'pending') onboarding_status,coalesce(r.kyc_status,'pending') kyc_status,r.provider_status,coalesce(r.contract_signature_required,false) contract_signature_required,r.pix_key_type,(r.pix_key is not null) pix_key_registered,r.last_synced_at,o.status registration_status,o.error_code from public.zp_product_organization_links l join public.zp_participants p on p.id=l.participant_id left join public.zp_provider_recipients r on r.participant_id=p.id and r.provider_code='z2pay' left join lateral (select status,error_code from public.zp_provider_operations where operation_type='recipient.create' and request_payload->>'participantId'=p.id::text order by updated_at desc limit 1) o on true where l.product_id=$1 and p.id=$2",[product.id,id]);
    if(!result.rowCount)return reply.code(404).send({error:"Recebedor não encontrado para este produto."});
    return {recipient:result.rows[0]};
  });

  app.post("/api/v1/recipients/:participantId/kyc-link",async(request,reply)=>{
    const product=await authenticateProductApiKey(pool,request,reply,"recipients:write");if(!product)return;
    if(!recipientEnvironmentAllowed(product.environment,process.env))return reply.code(409).send({error:"Link KYC indisponível neste ambiente."});
    const id=request.params.participantId;if(!UUID_RE.test(id))return reply.code(400).send({error:"Identificador inválido."});
    const externalRecipientId=await ensureProviderRecipient(product,id);
    if(!externalRecipientId)return reply.code(409).send({error:"O cadastro ainda não foi criado na Z2PAY. Confira os dados do titular e atualize o cadastro antes de abrir a verificação.",code:"recipient_not_created"});
    try{
      const response=await z2payRequest({method:"POST",path:"/recipients/"+encodeURIComponent(externalRecipientId)+"/kyc-link",idempotencyKey:"recipient:kyc-link:"+product.code+":"+id+":"+Date.now()});
      const data=response.data?.data??response.data,url=data?.kycUrl,expiresAt=data?.expiresAt;
      if(typeof url!=="string"||!url.startsWith("https://")||typeof expiresAt!=="string"||Number.isNaN(Date.parse(expiresAt)))throw new Error("Resposta da Z2PAY não contém link KYC válido.");
      return {kycUrl:url,expiresAt,ephemeral:true};
    }catch(error){return reply.code(error.status??502).send({error:safeError(error).message,code:error.code??"Z2PAY_KYC_LINK_FAILED"});}
  });

  app.post("/api/v1/recipients/:participantId/sync",async(request,reply)=>{
    const product=await authenticateProductApiKey(pool,request,reply,"recipients:write");if(!product)return;
    if(!recipientEnvironmentAllowed(product.environment,process.env))return reply.code(409).send({error:"Sincronização de recebedor indisponível neste ambiente."});
    const id=request.params.participantId;if(!UUID_RE.test(id))return reply.code(400).send({error:"Identificador inválido."});
    await ensureProviderRecipient(product,id);
    const linked=await pool.query("select r.id,r.external_recipient_id,r.kyc_status,p.metadata->>'kycSimulation' as kyc_simulation from public.zp_product_organization_links l join public.zp_provider_recipients r on r.participant_id=l.participant_id and r.provider_code='z2pay' join public.zp_participants p on p.id=l.participant_id where l.product_id=$1 and l.participant_id=$2",[product.id,id]);
    if(!linked.rowCount)return reply.code(409).send({error:"Cadastro ainda não criado na Z2PAY. Confira os dados do titular e atualize o cadastro.",code:"recipient_not_created"});
    if(product.environment==="sandbox"&&linked.rows[0].kyc_simulation==="true")return {synced:true,simulation:true,providerStatus:null,mappedStatus:linked.rows[0].kyc_status};
    try{
      const synced=await syncRecipientFromProvider(pool,id,linked.rows[0].external_recipient_id);
      return {synced:true,providerStatus:synced.providerStatus,mappedStatus:synced.kycStatus,contractSignatureRequired:synced.contractSignatureRequired};
    }catch(error){return reply.code(error.status??502).send({error:safeError(error).message,code:error.code??"Z2PAY_SYNC_FAILED"});}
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
      const stale=await pool.query("select r.id,r.external_recipient_id,r.participant_id from public.zp_provider_recipients r join public.zp_participants p on p.id=r.participant_id where r.provider_code=$1 and r.external_recipient_id is not null and r.kyc_status::text=any($2::text[]) and coalesce(p.metadata->>'kycSimulation','false')<>'true' and (r.last_synced_at is null or r.last_synced_at<now()-$3::interval) order by r.last_synced_at nulls first limit 5",["z2pay",["pending","under_review","action_required"],"15 minutes"]);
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