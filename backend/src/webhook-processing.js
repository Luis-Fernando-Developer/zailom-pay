import { getCurrentUser } from "./auth.js";

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const transitions={
  created:["pending","authorized","failed","cancelled"],
  pending:["authorized","paid","failed","cancelled"],
  authorized:["paid","failed","cancelled"],
  paid:["refunded","chargeback"],
  failed:[],cancelled:[],refunded:[],chargeback:[]
};
async function admin(pool,request,reply){
 const user=await getCurrentUser(pool,request);
 if(!user){reply.code(401).send({error:"Autenticação necessária."});return null}
 if(!["superadmin","admin"].includes(user.role)){reply.code(403).send({error:"Permissão insuficiente."});return null}
 return user;
}

export async function registerWebhookProcessingRoutes(app,pool){
 app.post("/api/v1/admin/integrations/z2pay/events/:eventId/reconcile",async(request,reply)=>{
  const user=await admin(pool,request,reply);if(!user)return;
  const {eventId}=request.params,body=request.body??{};
  if(!uuid.test(eventId)||!uuid.test(body.paymentId??"")||!Object.hasOwn(transitions,body.status))
   return reply.code(400).send({error:"Informe evento, pagamento e status normalizado válidos."});
  const client=await pool.connect();
  try{
   await client.query("begin");
   const event=await client.query("select id,external_event_id,event_type,processed_at from public.zp_provider_events where id=$1 and provider_code='z2pay' for update",[eventId]);
   if(!event.rowCount){await client.query("rollback");return reply.code(404).send({error:"Evento Z2PAY não encontrado."})}
   if(event.rows[0].processed_at){await client.query("rollback");return reply.code(409).send({error:"Este evento já foi conciliado."})}
   const payment=await client.query("select id,status,provider_code,external_payment_id,environment from public.zp_payments where id=$1 for update",[body.paymentId]);
   if(!payment.rowCount){await client.query("rollback");return reply.code(404).send({error:"Pagamento interno não encontrado."})}
   const current=payment.rows[0].status;
   if(payment.rows[0].environment==="simulation"||payment.rows[0].provider_code==="simulator"){
    await client.query("rollback");return reply.code(409).send({error:"Eventos reais da Z2PAY não podem alterar pagamentos simulados."});
   }
   if(payment.rows[0].provider_code&&payment.rows[0].provider_code!=="z2pay"){
    await client.query("rollback");return reply.code(409).send({error:"O pagamento está vinculado a outro provedor."});
   }
   if(body.externalPaymentId&&payment.rows[0].external_payment_id&&body.externalPaymentId!==payment.rows[0].external_payment_id){
    await client.query("rollback");return reply.code(409).send({error:"O pagamento já possui outro identificador externo vinculado."});
   }
   if(current!==body.status&&!transitions[current]?.includes(body.status)){
    await client.query("rollback");return reply.code(409).send({error:"Transição financeira não permitida: "+current+" → "+body.status+"."});
   }
   if(body.externalPaymentId!==undefined&&(typeof body.externalPaymentId!=="string"||body.externalPaymentId.length>180)){
    await client.query("rollback");return reply.code(400).send({error:"externalPaymentId inválido."});
   }
   await client.query(`update public.zp_payments set status=$2,
     external_payment_id=coalesce($3,external_payment_id),provider_code='z2pay',
     paid_at=case when $2='paid' then coalesce(paid_at,now()) else paid_at end,updated_at=now()
     where id=$1`,[body.paymentId,body.status,body.externalPaymentId??null]);
   await client.query(`insert into public.zp_payment_status_events
     (payment_id,source,from_status,to_status,external_event_id,metadata)
     values($1,'provider_webhook',$2,$3,$4,$5::jsonb)
     on conflict(source,external_event_id) do nothing`,
     [body.paymentId,current,body.status,event.rows[0].external_event_id,JSON.stringify({providerEventId:eventId,providerEventType:event.rows[0].event_type,operatorId:user.id})]);
   await client.query("update public.zp_provider_events set processed_at=now(),processing_error=null where id=$1",[eventId]);
   await client.query("insert into public.zp_auth_audit(user_id,event_type,metadata) values($1,'z2pay_event_reconciled',$2::jsonb)",
    [user.id,JSON.stringify({providerEventId:eventId,paymentId:body.paymentId,fromStatus:current,toStatus:body.status})]);
   await client.query("commit");
   return {processed:true,eventId,paymentId:body.paymentId,status:body.status,
    note:"Status normalizado conciliado. O reconhecimento de liquidação e os lançamentos contábeis automáticos dependem do mapeamento validado do contrato Z2PAY."};
  }catch(error){await client.query("rollback");throw error}finally{client.release()}
 });
}
