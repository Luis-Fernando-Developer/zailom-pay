import { createHash } from "node:crypto";
import { authenticateProductApiKey } from "./integrations.js";
import { getCurrentUser } from "./auth.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const amount = value => typeof value === "string" && /^[1-9][0-9]{0,17}$/.test(value) ? value :
  Number.isSafeInteger(value) && value > 0 ? String(value) : null;
const hash = value => createHash("sha256").update(value).digest("hex");

async function admin(pool, request, reply) {
  const user=await getCurrentUser(pool,request);
  if(!user){reply.code(401).send({error:"Autenticação necessária."});return null;}
  if(!["superadmin","admin"].includes(user.role)){reply.code(403).send({error:"Permissão insuficiente."});return null;}
  return user;
}

export async function registerPaymentRoutes(app,pool){
  app.post("/api/v1/payments",async(request,reply)=>{
    const product=await authenticateProductApiKey(pool,request,reply,"payments:write");
    if(!product)return;
    const body=request.body??{}, amountMinor=amount(body.amountMinor);
    const key=typeof body.idempotencyKey==="string"?body.idempotencyKey.trim():"";
    const currency=typeof body.currency==="string"?body.currency.toUpperCase():"BRL";
    const organizationId=body.organizationId??null;
    const externalReference=typeof body.externalReference==="string"?body.externalReference.trim():null;
    const description=typeof body.description==="string"?body.description.trim().slice(0,240):null;
    if(!amountMinor||!/^[A-Z]{3}$/.test(currency)||!/^[A-Za-z0-9_.:-]{8,128}$/.test(key))
      return reply.code(400).send({error:"Informe amountMinor em centavos inteiros, currency e idempotencyKey válidos."});
    if(organizationId!==null&&!uuid.test(organizationId))return reply.code(400).send({error:"organizationId inválido."});
    if(externalReference&&externalReference.length>160)return reply.code(400).send({error:"externalReference deve ter até 160 caracteres."});
    const requestHash=hash(JSON.stringify({product:product.code,amountMinor,currency,organizationId,externalReference,description}));
    const scopedIdempotencyKey=product.code+":"+key;
    const result=await pool.query(`insert into public.zp_payments
      (product_id,organization_id,amount_minor,currency,idempotency_key,request_hash,external_reference,description,environment,metadata)
      values($1,$2,$3::bigint,$4,$5,$6,$7,$8,$9,$10::jsonb)
      on conflict(idempotency_key) do nothing
      returning id,status,amount_minor::text,currency,external_reference,created_at`,
      [product.id,organizationId,amountMinor,currency,scopedIdempotencyKey,requestHash,externalReference,description,product.environment,JSON.stringify({createdByApiKeyId:product.apiKeyId})]);
    if(!result.rowCount){
      const existing=await pool.query("select id,status,amount_minor::text,currency,external_reference,created_at,request_hash from public.zp_payments where idempotency_key=$1",[scopedIdempotencyKey]);
      if(!existing.rowCount)return reply.code(409).send({error:"Não foi possível confirmar a idempotência da cobrança."});
      if(existing.rows[0].request_hash!==requestHash)return reply.code(409).send({error:"idempotencyKey já utilizada com dados diferentes."});
      delete existing.rows[0].request_hash;
      return {payment:existing.rows[0],alreadyCreated:true,providerAction:"not_started"};
    }
    return reply.code(201).send({payment:result.rows[0],alreadyCreated:false,providerAction:"not_started",
      note:"Registro interno criado. Nenhuma cobrança foi enviada ao provedor e nenhum pagamento foi confirmado."});
  });

  app.get("/api/v1/payments/:id",async(request,reply)=>{
    const product=await authenticateProductApiKey(pool,request,reply,"payments:read");
    if(!product)return;
    if(!uuid.test(request.params.id))return reply.code(400).send({error:"Identificador inválido."});
    const result=await pool.query(`select id,status,amount_minor::text,currency,external_reference,created_at,updated_at,paid_at
      from public.zp_payments where id=$1 and product_id=$2`,[request.params.id,product.id]);
    if(!result.rowCount)return reply.code(404).send({error:"Pagamento não encontrado."});
    return {payment:result.rows[0]};
  });

  app.get("/api/v1/admin/payments",async(request,reply)=>{
    if(!await admin(pool,request,reply))return;
    const limit=Math.min(100,Math.max(1,Number.parseInt(request.query?.limit??"50",10)||50));
    const result=await pool.query(`select x.id,p.code as product_code,o.trade_name,x.amount_minor::text,x.currency,
      x.status,x.provider_code,x.external_payment_id,x.external_reference,x.environment,x.created_at,x.updated_at,x.paid_at
      from public.zp_payments x join public.zp_products p on p.id=x.product_id
      left join public.zp_organizations o on o.id=x.organization_id
      order by x.created_at desc limit $1`,[limit]);
    return {payments:result.rows};
  });
}
