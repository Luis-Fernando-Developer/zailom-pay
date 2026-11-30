import { randomUUID } from "node:crypto";
import { getCurrentUser } from "./auth.js";

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const allowed=new Set(["pending","authorized","paid","failed","cancelled","refunded","chargeback"]);
const transitions={created:["pending","authorized","failed","cancelled"],pending:["authorized","paid","failed","cancelled"],authorized:["paid","failed","cancelled"],paid:["refunded","chargeback"],failed:[],cancelled:[],refunded:[],chargeback:[]};
async function admin(pool,request,reply){
 const user=await getCurrentUser(pool,request);
 if(!user){reply.code(401).send({error:"Autenticação necessária."});return null}
 if(!["superadmin","admin"].includes(user.role)){reply.code(403).send({error:"Permissão insuficiente."});return null}
 return user;
}
export async function registerPaymentSimulatorRoutes(app,pool){
 app.post("/api/v1/admin/simulator/payments",async(request,reply)=>{
  const user=await admin(pool,request,reply);if(!user)return;
  if(process.env.ZAILOM_SIMULATOR_ENABLED!=="true")return reply.code(403).send({error:"Simulador desativado. Habilite ZAILOM_SIMULATOR_ENABLED=true explicitamente na stack."});
  const b=request.body??{},minor=typeof b.amountMinor==="string"&&/^[1-9][0-9]{0,17}$/.test(b.amountMinor)?b.amountMinor:null;
  if(!minor||!["booking","flow","orbit","other"].includes(b.productCode))return reply.code(400).send({error:"Informe produto e amountMinor em centavos inteiros."});
  if(b.organizationId!=null&&!uuid.test(b.organizationId))return reply.code(400).send({error:"organizationId inválido."});
  const client=await pool.connect();
  try{
   await client.query("begin");
   const simKey="sim:"+randomUUID();
   const result=await client.query(`insert into public.zp_payments(product_id,organization_id,provider_code,amount_minor,currency,status,idempotency_key,request_hash,environment,description,metadata)
    select p.id,$2,'simulator',$3::bigint,'BRL','created',$4,$5,'simulation',$6,$7::jsonb
    from public.zp_products p where p.code=$1 and p.active=true returning id,status,amount_minor::text,currency,created_at`,
    [b.productCode,b.organizationId??null,minor,simKey,"simulation:"+randomUUID(),typeof b.description==="string"?b.description.slice(0,180):"Pagamento simulado",JSON.stringify({simulated:true,createdBy:user.id})]);
   if(!result.rowCount){await client.query("rollback");return reply.code(400).send({error:"Produto não encontrado ou inativo."})}
   await client.query("insert into public.zp_payment_status_events(payment_id,source,to_status,metadata) values($1,'simulator','created',$2::jsonb)",[result.rows[0].id,JSON.stringify({simulated:true,operatorId:user.id})]);
   await client.query("insert into public.zp_auth_audit(user_id,event_type,metadata) values($1,'simulated_payment_created',$2::jsonb)",[user.id,JSON.stringify({paymentId:result.rows[0].id,amountMinor:minor,productCode:b.productCode})]);
   await client.query("commit");
   return reply.code(201).send({payment:result.rows[0],simulated:true,note:"Registro fictício. Nenhum provedor foi chamado e nenhum lançamento financeiro real foi criado."});
  }catch(e){await client.query("rollback");throw e}finally{client.release()}
 });
 app.post("/api/v1/admin/simulator/payments/:id/transition",async(request,reply)=>{
  const user=await admin(pool,request,reply);if(!user)return;
  if(process.env.ZAILOM_SIMULATOR_ENABLED!=="true")return reply.code(403).send({error:"Simulador desativado."});
  const id=request.params.id,status=request.body?.status;
  if(!uuid.test(id)||!allowed.has(status))return reply.code(400).send({error:"Pagamento ou status inválido."});
  const client=await pool.connect();
  try{
   await client.query("begin");
   const p=await client.query("select id,status from public.zp_payments where id=$1 and provider_code='simulator' and environment='simulation' for update",[id]);
   if(!p.rowCount){await client.query("rollback");return reply.code(404).send({error:"Pagamento simulado não encontrado."})}
   const current=p.rows[0].status;
   if(current!==status&&!transitions[current]?.includes(status)){await client.query("rollback");return reply.code(409).send({error:"Transição simulada inválida: "+current+" → "+status})}
   await client.query("update public.zp_payments set status=$2,paid_at=case when $2='paid' then coalesce(paid_at,now()) else paid_at end,updated_at=now() where id=$1",[id,status]);
   await client.query("insert into public.zp_payment_status_events(payment_id,source,from_status,to_status,metadata) values($1,'simulator',$2,$3,$4::jsonb)",[id,current,status,JSON.stringify({simulated:true,operatorId:user.id})]);
   await client.query("insert into public.zp_auth_audit(user_id,event_type,metadata) values($1,'simulated_payment_transition',$2::jsonb)",[user.id,JSON.stringify({paymentId:id,fromStatus:current,toStatus:status})]);
   await client.query("commit");
   return {paymentId:id,fromStatus:current,status,simulated:true,note:"A simulação não chama a Z2PAY nem altera saldos contábeis."};
  }catch(e){await client.query("rollback");throw e}finally{client.release()}
 });
}
