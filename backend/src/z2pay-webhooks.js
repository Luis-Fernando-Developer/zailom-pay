import { createHmac, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";

function verifySignature(rawBody,signature,secret){
  if(typeof signature!=="string"||!/^[a-f0-9]{64}$/i.test(signature)||!secret)return false;
  const expected=createHmac("sha256",secret).update(rawBody).digest();
  const received=Buffer.from(signature,"hex");
  return expected.length===received.length&&timingSafeEqual(expected,received);
}

export async function registerZ2PayWebhookRoutes(app,pool){
  app.post("/api/v1/webhooks/z2pay",{
    bodyLimit:1024*1024,
    preParsing:async(request,_reply,payload)=>{
      const chunks=[];
      for await(const chunk of payload)chunks.push(Buffer.from(chunk));
      const rawBody=Buffer.concat(chunks);
      request.z2payRawBody=rawBody;
      return Readable.from([rawBody]);
    }
  },async(request,reply)=>{
    const secret=process.env.Z2PAY_WEBHOOK_SECRET;
    if(!secret)return reply.code(503).send({error:"Webhook Z2PAY ainda não configurado."});
    const rawBody=request.z2payRawBody;
    const signature=request.headers["x-webhook-signature"];
    if(!rawBody||!verifySignature(rawBody,signature,secret))
      return reply.code(401).send({error:"Assinatura do webhook inválida."});

    const event=request.body;
    if(!event||typeof event!=="object"||typeof event.id!=="string"||
       !event.id.startsWith("whd_")||typeof event.type!=="string"||
       !event.data||typeof event.data!=="object")
      return reply.code(400).send({error:"Envelope de evento Z2PAY inválido."});

    try{
      const saved=await pool.query(`
        insert into public.zp_provider_events(provider_code,external_event_id,event_type,payload)
        values('z2pay',$1,$2,$3::jsonb)
        on conflict(provider_code,external_event_id) do nothing
        returning id
      `,[event.id,event.type,JSON.stringify(event)]);
      return reply.code(200).send({received:true,duplicate:saved.rowCount===0});
    }catch(error){
      request.log.error({err:error,eventId:event.id,eventType:event.type},"Failed to persist Z2PAY webhook");
      return reply.code(500).send({error:"Não foi possível registrar o evento. A Z2PAY poderá reenviar."});
    }
  });
}
