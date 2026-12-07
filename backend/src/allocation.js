import { getCurrentUser } from "./auth.js";

const UUID_RE=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const products=new Set(["booking","flow","orbit","other"]);
const eventPattern=/^[a-zA-Z0-9_.:-]{2,80}$/;
const feeModes=new Set(["platform","proportional"]);
const chargebackModes=new Set(["platform","recipients","split"]);

async function requireAdmin(pool,request,reply){
  const user=await getCurrentUser(pool,request);
  if(!user){reply.code(401).send({error:"Autenticação necessária."});return null;}
  if(!["superadmin","admin"].includes(user.role)){reply.code(403).send({error:"Permissão insuficiente."});return null;}
  return user;
}


function hasSameOrigin(request){
  const origin=request.headers.origin;
  const host=request.headers.host;
  if(!origin||!host)return false;
  try{
    const parsed=new URL(origin);
    if(parsed.host.toLowerCase()!==String(host).toLowerCase())return false;
    if(!["http:","https:"].includes(parsed.protocol))return false;
    if(process.env.NODE_ENV==="production"&&parsed.protocol!=="https:")return false;
    return true;
  }catch{return false}
}

async function requireSuperAdmin(pool,request,reply){
  if(!hasSameOrigin(request)){reply.code(403).send({error:"Origem da requisição não autorizada."});return null;}
  const user=await getCurrentUser(pool,request);
  if(!user){reply.code(401).send({error:"Autenticação necessária."});return null;}
  if(user.role!=="superadmin"){reply.code(403).send({error:"Somente o superadmin pode alterar regras de distribuição."});return null;}
  return user;
}

function normalizeItems(items){
  if(!Array.isArray(items)||items.length<1||items.length>50)throw new Error("Informe de 1 a 50 participantes na distribuição.");
  const seen=new Set();
  let totalBps=0n;
  const normalized=items.map((item,index)=>{
    const participantId=item?.participantId;
    const kind=item?.allocationKind;
    const value=String(item?.allocationValue??"");
    if(!UUID_RE.test(participantId??"")||seen.has(participantId))throw new Error("Participante inválido ou repetido na distribuição.");
    seen.add(participantId);
    if(!["percentage","fixed"].includes(kind)||!/^\d{1,18}$/.test(value)||BigInt(value)<=0n)throw new Error("Tipo ou valor de distribuição inválido.");
    if(kind==="percentage"){
      if(BigInt(value)>10000n)throw new Error("Percentual não pode ultrapassar 100%.");
      totalBps+=BigInt(value);
    }
    if(typeof item.chargebackLiable!=="boolean"&&item.chargebackLiable!==undefined)throw new Error("Responsabilidade por chargeback inválida.");
    return {participantId,kind,value,chargebackLiable:item.chargebackLiable===true,position:index};
  });
  if(totalBps>10000n)throw new Error("A soma dos percentuais não pode ultrapassar 100%.");
  return normalized;
}

function calculateAllocation(rule,items,grossMinor){
  const gross=BigInt(grossMinor);
  const percentItems=items.filter(item=>item.allocation_kind==="percentage");
  const totalBps=percentItems.reduce((sum,item)=>sum+BigInt(item.allocation_value),0n);
  const percentTarget=(gross*totalBps+5000n)/10000n;
  const floors=new Map();
  let floorTotal=0n;
  const fractions=percentItems.map((item,index)=>{
    const numerator=gross*BigInt(item.allocation_value);
    const floor=numerator/10000n;
    const remainder=numerator%10000n;
    floors.set(item.participant_id,floor);
    floorTotal+=floor;
    return {participantId:item.participant_id,remainder,index:item.position??index};
  });
  let centsToDistribute=percentTarget-floorTotal;
  fractions.sort((a,b)=>a.remainder===b.remainder?a.index-b.index:(a.remainder>b.remainder?-1:1));
  for(let i=0;centsToDistribute>0n&&i<fractions.length;i++,centsToDistribute--){
    const id=fractions[i].participantId;
    floors.set(id,(floors.get(id)??0n)+1n);
  }
  const result=[];
  let allocated=0n;
  for(const item of items){
    const value=BigInt(item.allocation_value);
    const amount=item.allocation_kind==="fixed"?value:(floors.get(item.participant_id)??0n);
    allocated+=amount;
    const chargebackLiable=rule.chargeback_liability_mode==="platform"?false:
      rule.chargeback_liability_mode==="recipients"?true:item.chargeback_liable;
    result.push({
      participantId:item.participant_id,
      allocationKind:item.allocation_kind,
      allocationValue:value.toString(),
      amountMinor:amount.toString(),
      chargebackLiable
    });
  }
  if(allocated>gross)throw new Error("A distribuição ultrapassa o valor bruto da venda.");
  const remainder=gross-allocated;
  if(rule.residual_participant_id){
    const existing=result.find(item=>item.participantId===rule.residual_participant_id);
    const chargebackLiable=rule.chargeback_liability_mode==="platform"?false:
      rule.chargeback_liability_mode==="recipients"?true:
      (existing?existing.chargebackLiable:rule.residual_chargeback_liable===true);
    if(existing){
      existing.amountMinor=(BigInt(existing.amountMinor)+remainder).toString();
      existing.residualMinor=remainder.toString();
      existing.chargebackLiable=chargebackLiable;
    }else{
      result.push({participantId:rule.residual_participant_id,allocationKind:"remainder",allocationValue:null,amountMinor:remainder.toString(),chargebackLiable,residualMinor:remainder.toString()});
    }
    allocated+=remainder;
  }else if(remainder!==0n){
    throw new Error("A distribuição não fecha com o valor bruto. Configure um participante para receber o saldo residual.");
  }
  if(allocated!==gross)throw new Error("A distribuição não fechou em centavos.");
  return result;
}

export async function registerAllocationRoutes(app,pool){
  app.get("/api/v1/admin/allocation-rules",async(request,reply)=>{
    if(!await requireAdmin(pool,request,reply))return;
    const productCode=request.query?.productCode;
    if(productCode&&!products.has(productCode))return reply.code(400).send({error:"Produto inválido."});
    const result=await pool.query(`
      select r.id,p.code as product_code,r.organization_id,
             o.trade_name,o.legal_name,
             r.event_type,r.version,r.status,r.fee_allocation_mode,r.chargeback_liability_mode,
             r.residual_participant_id,r.currency,r.valid_from,r.valid_until,r.created_at,r.updated_at,
             coalesce(rule_items.items,'[]'::jsonb) as items
        from public.zp_allocation_rules r
        join public.zp_products p on p.id=r.product_id
        left join public.zp_organizations o on o.id=r.organization_id
        left join lateral (
          select jsonb_agg(jsonb_build_object(
            'participantId',i.participant_id,'participantName',part.display_name,
            'allocationKind',i.allocation_kind,'allocationValue',i.allocation_value::text,
            'chargebackLiable',i.chargeback_liable,'position',i.position
          ) order by i.position) as items
            from public.zp_allocation_rule_items i
            left join public.zp_participants part on part.id=i.participant_id
           where i.rule_id=r.id
        ) rule_items on true
       where ($1::text is null or p.code::text=$1)
       order by p.code,r.event_type,r.organization_id nulls first,r.version desc
       limit 500
    `,[productCode??null]);
    return {rules:result.rows};
  });

  app.post("/api/v1/admin/allocation-rules",async(request,reply)=>{
    const user=await requireSuperAdmin(pool,request,reply);if(!user)return;
    const body=request.body??{};
    const productCode=body.productCode;
    const organizationId=body.organizationId??null;
    const eventType=typeof body.eventType==="string"?body.eventType.trim():"";
    const feeMode=body.feeAllocationMode??"platform";
    const chargebackMode=body.chargebackLiabilityMode??"split";
    const residualId=body.residualParticipantId??null;
    const residualChargebackLiable=body.residualChargebackLiable===true;
    if(!products.has(productCode)||!eventPattern.test(eventType))return reply.code(400).send({error:"Produto ou operação inválidos."});
    if(organizationId!==null&&!UUID_RE.test(organizationId))return reply.code(400).send({error:"Empresa inválida."});
    if(residualId!==null&&!UUID_RE.test(residualId))return reply.code(400).send({error:"Participante residual inválido."});
    if(!feeModes.has(feeMode)||!chargebackModes.has(chargebackMode))return reply.code(400).send({error:"Política de taxa ou chargeback inválida."});
    let items;try{items=normalizeItems(body.items)}catch(e){return reply.code(400).send({error:e.message})}
    const client=await pool.connect();
    try{
      await client.query("begin");
      await client.query("select pg_advisory_xact_lock(hashtext($1)::bigint)",[`allocation:${productCode}:${organizationId??"global"}:${eventType}`]);
      const product=await client.query("select id from public.zp_products where code=$1 and active=true",[productCode]);
      if(!product.rowCount){await client.query("rollback");return reply.code(404).send({error:"Produto não encontrado ou inativo."})}
      if(organizationId){
        const org=await client.query("select id from public.zp_organizations where id=$1 and status='active' for share",[organizationId]);
        if(!org.rowCount){await client.query("rollback");return reply.code(404).send({error:"Empresa não encontrada ou inativa."})}
      }
      const ids=items.map(x=>x.participantId).concat(residualId?[residualId]:[]);
      const participants=await client.query("select id from public.zp_participants where id=any($1::uuid[]) and status='active'",[ids]);
      if(participants.rowCount!==new Set(ids).size){await client.query("rollback");return reply.code(400).send({error:"Um ou mais participantes não existem ou estão inativos."})}
      const versionResult=await client.query(`select coalesce(max(version),0)+1 as version from public.zp_allocation_rules where product_id=$1 and organization_id is not distinct from $2::uuid and event_type=$3`,[product.rows[0].id,organizationId,eventType]);
      const version=versionResult.rows[0].version;
      const created=await client.query(`insert into public.zp_allocation_rules
        (product_id,organization_id,event_type,version,fee_allocation_mode,chargeback_liability_mode,residual_participant_id,residual_chargeback_liable,created_by)
        values($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id,version,status`,
        [product.rows[0].id,organizationId,eventType,version,feeMode,chargebackMode,residualId,residualChargebackLiable,user.id]);
      for(const item of items){
        await client.query(`insert into public.zp_allocation_rule_items
          (rule_id,participant_id,allocation_kind,allocation_value,chargeback_liable,position)
          values($1,$2,$3,$4::bigint,$5,$6)`,
          [created.rows[0].id,item.participantId,item.kind,item.value,item.chargebackLiable,item.position]);
      }
      await client.query("insert into public.zp_auth_audit(user_id,event_type,metadata) values($1,'allocation_rule_created',$2::jsonb)",
        [user.id,JSON.stringify({ruleId:created.rows[0].id,productCode,organizationId,eventType,version})]);
      await client.query("commit");
      return reply.code(201).send({rule:{id:created.rows[0].id,version:created.rows[0].version,status:"inactive"}});
    }catch(error){await client.query("rollback");throw error}
    finally{client.release()}
  });

  app.put("/api/v1/admin/allocation-rules/:ruleId",async(request,reply)=>{
    const user=await requireSuperAdmin(pool,request,reply);if(!user)return;
    const {ruleId}=request.params;if(!UUID_RE.test(ruleId))return reply.code(400).send({error:"Regra inválida."});
    const body=request.body??{}, eventType=typeof body.eventType==="string"?body.eventType.trim():"";
    const productCode=body.productCode, organizationId=body.organizationId??null, residualId=body.residualParticipantId??null;
    const feeMode=body.feeAllocationMode??"platform", chargebackMode=body.chargebackLiabilityMode??"split";
    if(!products.has(productCode)||!eventPattern.test(eventType))return reply.code(400).send({error:"Produto ou operação inválidos."});
    if(organizationId!==null&&!UUID_RE.test(organizationId))return reply.code(400).send({error:"Empresa inválida."});
    if(residualId!==null&&!UUID_RE.test(residualId))return reply.code(400).send({error:"Participante residual inválido."});
    if(!feeModes.has(feeMode)||!chargebackModes.has(chargebackMode))return reply.code(400).send({error:"Política de taxa ou chargeback inválida."});
    let items;try{items=normalizeItems(body.items)}catch(e){return reply.code(400).send({error:e.message})}
    const client=await pool.connect();
    try{
      await client.query("begin");
      const current=await client.query("select * from public.zp_allocation_rules where id=$1 for update",[ruleId]);
      if(!current.rowCount){await client.query("rollback");return reply.code(404).send({error:"Regra não encontrada."})}
      if(current.rows[0].status!=="inactive"){await client.query("rollback");return reply.code(409).send({error:"Somente regras desativadas podem ser editadas."})}
      if(residualId&&items.some(item=>item.participantId===residualId)){/* residual may also receive a regular allocation */}
      const product=await client.query("select id from public.zp_products where code=$1 and active=true",[productCode]);
      if(!product.rowCount){await client.query("rollback");return reply.code(404).send({error:"Produto não encontrado ou inativo."})}
      if(organizationId){const org=await client.query("select id from public.zp_organizations where id=$1 and status='active'",[organizationId]);if(!org.rowCount){await client.query("rollback");return reply.code(404).send({error:"Empresa não encontrada ou inativa."})}}
      const ids=items.map(x=>x.participantId).concat(residualId?[residualId]:[]);
      const participants=await client.query("select id from public.zp_participants where id=any($1::uuid[]) and status='active'",[ids]);
      if(participants.rowCount!==new Set(ids).size){await client.query("rollback");return reply.code(400).send({error:"Um ou mais participantes não existem ou estão inativos."})}
      await client.query("update public.zp_allocation_rules set product_id=$2,organization_id=$3,event_type=$4,fee_allocation_mode=$5,chargeback_liability_mode=$6,residual_participant_id=$7,residual_chargeback_liable=$8,updated_at=now() where id=$1",[ruleId,product.rows[0].id,organizationId,eventType,feeMode,chargebackMode,residualId,body.residualChargebackLiable===true]);
      await client.query("delete from public.zp_allocation_rule_items where rule_id=$1",[ruleId]);
      for(const item of items)await client.query("insert into public.zp_allocation_rule_items(rule_id,participant_id,allocation_kind,allocation_value,chargeback_liable,position) values($1,$2,$3,$4::bigint,$5,$6)",[ruleId,item.participantId,item.kind,item.value,item.chargebackLiable,item.position]);
      await client.query("insert into public.zp_auth_audit(user_id,event_type,metadata) values($1,'allocation_rule_updated',$2::jsonb)",[user.id,JSON.stringify({ruleId})]);
      await client.query("commit");return {updated:true,ruleId};
    }catch(error){await client.query("rollback");throw error}finally{client.release()}
  });

  app.delete("/api/v1/admin/allocation-rules/:ruleId",async(request,reply)=>{
    const user=await requireSuperAdmin(pool,request,reply);if(!user)return;
    const {ruleId}=request.params;if(!UUID_RE.test(ruleId))return reply.code(400).send({error:"Regra inválida."});
    const client=await pool.connect();
    try{
      await client.query("begin");
      const rule=await client.query("select id,status from public.zp_allocation_rules where id=$1 for update",[ruleId]);
      if(!rule.rowCount){await client.query("rollback");return reply.code(404).send({error:"Regra não encontrada."})}
      if(rule.rows[0].status!=="inactive"){await client.query("rollback");return reply.code(409).send({error:"A regra precisa estar desativada para ser excluída."})}
      const snapshots=await client.query("select 1 from public.zp_allocation_snapshots where allocation_rule_id=$1 limit 1",[ruleId]);
      if(snapshots.rowCount){await client.query("rollback");return reply.code(409).send({error:"Esta regra possui histórico financeiro e não pode ser excluída. Mantenha-a desativada para preservar a auditoria."})}
      await client.query("delete from public.zp_allocation_rule_items where rule_id=$1",[ruleId]);
      await client.query("delete from public.zp_allocation_rules where id=$1",[ruleId]);
      await client.query("insert into public.zp_auth_audit(user_id,event_type,metadata) values($1,'allocation_rule_deleted',$2::jsonb)",[user.id,JSON.stringify({ruleId})]);
      await client.query("commit");return {deleted:true,ruleId};
    }catch(error){await client.query("rollback");throw error}finally{client.release()}
  });

  app.post("/api/v1/admin/allocation-rules/:ruleId/activate",async(request,reply)=>{
    const user=await requireSuperAdmin(pool,request,reply);if(!user)return;
    const {ruleId}=request.params;
    if(!UUID_RE.test(ruleId))return reply.code(400).send({error:"Regra inválida."});
    const client=await pool.connect();
    try{
      await client.query("begin");
      const rule=await client.query(`select r.*,p.code as product_code from public.zp_allocation_rules r
        join public.zp_products p on p.id=r.product_id where r.id=$1 for update`,[ruleId]);
      if(!rule.rowCount){await client.query("rollback");return reply.code(404).send({error:"Regra não encontrada."})}
      if(rule.rows[0].status==="active"){await client.query("rollback");return reply.code(409).send({error:"Esta regra já está ativa."})}
      const recipients=await client.query(`select i.participant_id,p.display_name,r.external_recipient_id,r.onboarding_status,r.kyc_status
        from public.zp_allocation_rule_items i
        join public.zp_participants p on p.id=i.participant_id
        left join public.zp_provider_recipients r on r.participant_id=p.id and r.provider_code='z2pay'
        where i.rule_id=$1
        union all
        select p.id,p.display_name,r.external_recipient_id,r.onboarding_status,r.kyc_status
        from public.zp_participants p
        left join public.zp_provider_recipients r on r.participant_id=p.id and r.provider_code='z2pay'
        where p.id=$2`,[ruleId,rule.rows[0].residual_participant_id??"00000000-0000-0000-0000-000000000000"]);
      if(!recipients.rowCount){await client.query("rollback");return reply.code(409).send({error:"A regra precisa ter pelo menos um recebedor."})}
      const notReady=recipients.rows.filter(r=>!r.external_recipient_id||r.onboarding_status!=="approved"||r.kyc_status!=="approved");
      if(notReady.length){await client.query("rollback");return reply.code(409).send({error:"Todos os participantes precisam estar vinculados e aprovados na Z2PAY antes de ativar a regra.",participants:notReady.map(r=>({id:r.participant_id,name:r.display_name,onboardingStatus:r.onboarding_status??"not_started",kycStatus:r.kyc_status??"not_started"}))})}
      const active=await client.query("select id from public.zp_allocation_rules where product_id=$1 and organization_id is not distinct from $2::uuid and regexp_replace(event_type,'-v[0-9]+
      await client.query("update public.zp_allocation_rules set status='active',valid_from=now(),valid_until=null,updated_at=now() where id=$1",[ruleId]);
      await client.query("insert into public.zp_auth_audit(user_id,event_type,metadata) values($1,'allocation_rule_activated',$2::jsonb)",
        [user.id,JSON.stringify({ruleId,version:rule.rows[0].version,productCode:rule.rows[0].product_code})]);
      await client.query("commit");
      return {activated:true,ruleId,version:rule.rows[0].version};
    }catch(error){await client.query("rollback");if(error.code==="23505")return reply.code(409).send({error:"Já existe uma regra ativa para este produto e operação."});throw error}
    finally{client.release()}
  });


  app.post("/api/v1/admin/allocation-rules/:ruleId/deactivate",async(request,reply)=>{
    const user=await requireSuperAdmin(pool,request,reply);if(!user)return;
    const id=request.params.ruleId;if(!UUID_RE.test(id))return reply.code(400).send({error:"Regra inválida."});
    const r=await pool.query("update public.zp_allocation_rules set status='inactive',valid_until=now(),updated_at=now() where id=$1 and status='active' returning id",[id]);
    if(!r.rowCount)return reply.code(409).send({error:"A regra não existe ou já está desativada."});
    await pool.query("insert into public.zp_auth_audit(user_id,event_type,metadata) values($1,'allocation_rule_deactivated',$2::jsonb)",[user.id,JSON.stringify({ruleId:id})]);return {deactivated:true,ruleId:id};
  });
  app.post("/api/v1/admin/allocation-rules/:ruleId/new-version",async(request,reply)=>{
    const user=await requireSuperAdmin(pool,request,reply);if(!user)return;
    const id=request.params.ruleId;if(!UUID_RE.test(id))return reply.code(400).send({error:"Regra inválida."});
    const client=await pool.connect();try{await client.query("begin");
    const q=await client.query("select * from public.zp_allocation_rules where id=$1 for update",[id]);if(!q.rowCount){await client.query("rollback");return reply.code(404).send({error:"Regra não encontrada."})}
    const s=q.rows[0],base=s.event_type.replace(/-v[0-9]+$/,"");
    const vr=await client.query("select coalesce(max(version),0)+1 as version from public.zp_allocation_rules where product_id=$1 and organization_id is not distinct from $2::uuid and (event_type=$3 or event_type like $3||'-v%')",[s.product_id,s.organization_id,base]);
    const v=Number(vr.rows[0].version),name=base+"-v"+v;
    const n=await client.query("insert into public.zp_allocation_rules(product_id,organization_id,event_type,version,status,fee_allocation_mode,chargeback_liability_mode,residual_participant_id,residual_chargeback_liable,created_by) values($1,$2,$3,$4,'inactive',$5,$6,$7,$8,$9) returning id,version,status,event_type",[s.product_id,s.organization_id,name,v,s.fee_allocation_mode,s.chargeback_liability_mode,s.residual_participant_id,s.residual_chargeback_liable,user.id]);
    await client.query("insert into public.zp_allocation_rule_items(rule_id,participant_id,allocation_kind,allocation_value,chargeback_liable,position) select $1,participant_id,allocation_kind,allocation_value,chargeback_liable,position from public.zp_allocation_rule_items where rule_id=$2",[n.rows[0].id,id]);
    await client.query("insert into public.zp_auth_audit(user_id,event_type,metadata) values($1,'allocation_rule_version_created',$2::jsonb)",[user.id,JSON.stringify({sourceRuleId:id,newRuleId:n.rows[0].id,version:v,eventType:name})]);
    await client.query("commit");return reply.code(201).send({rule:n.rows[0]})}catch(e){await client.query("rollback");throw e}finally{client.release()}
  });
  app.post("/api/v1/admin/allocation-rules/:ruleId/simulate",async(request,reply)=>{
    if(!await requireAdmin(pool,request,reply))return;
    const {ruleId}=request.params;
    const gross=String(request.body?.amountMinor??"");
    if(!UUID_RE.test(ruleId)||!/^\d{1,18}$/.test(gross)||BigInt(gross)<=0n)return reply.code(400).send({error:"Regra ou valor bruto inválido."});
    const ruleResult=await pool.query("select * from public.zp_allocation_rules where id=$1",[ruleId]);
    if(!ruleResult.rowCount)return reply.code(404).send({error:"Regra não encontrada."});
    const itemResult=await pool.query("select participant_id,allocation_kind,allocation_value::text,chargeback_liable,position from public.zp_allocation_rule_items where rule_id=$1 order by position",[ruleId]);
    try{
      const allocations=calculateAllocation(ruleResult.rows[0],itemResult.rows,gross);
      const feeMinor=String(request.body?.platformFeeMinor??"0");
      if(!/^\d{1,18}$/.test(feeMinor)||BigInt(feeMinor)>BigInt(gross))return reply.code(400).send({error:"Taxa da plataforma inválida ou maior que o valor bruto."});
      const fee=BigInt(feeMinor);
      const feeShares=new Map();
      if(ruleResult.rows[0].fee_allocation_mode==="proportional"&&fee>0n){
        let assigned=0n;
        const fractions=allocations.map((item,index)=>{
          const numerator=fee*BigInt(item.amountMinor);
          const base=numerator/BigInt(gross);
          const remainder=numerator%BigInt(gross);
          feeShares.set(item.participantId,base);assigned+=base;
          return {participantId:item.participantId,remainder,index};
        });
        fractions.sort((x,y)=>x.remainder===y.remainder?x.index-y.index:(x.remainder>y.remainder?-1:1));
        for(let i=0;assigned<fee&&i<fractions.length;i++,assigned++)
          feeShares.set(fractions[i].participantId,(feeShares.get(fractions[i].participantId)??0n)+1n);
      }else{
        for(const item of allocations)feeShares.set(item.participantId,0n);
      }
      const finalAllocations=allocations.map(item=>{
        const grossShare=BigInt(item.amountMinor),feeShare=feeShares.get(item.participantId)??0n;
        return {...item,grossAmountMinor:grossShare.toString(),feeShareMinor:feeShare.toString(),amountMinor:(grossShare-feeShare).toString()};
      });
      const netTotal=finalAllocations.reduce((sum,item)=>sum+BigInt(item.amountMinor),0n);
      return {ruleId,version:ruleResult.rows[0].version,grossMinor:gross,currency:ruleResult.rows[0].currency,
        platformFeeMinor:fee.toString(),feeAllocationMode:ruleResult.rows[0].fee_allocation_mode,
        feeChargedTo:ruleResult.rows[0].fee_allocation_mode==="platform"?"zailom":"recipients",
        netMinor:netTotal.toString(),chargebackLiabilityMode:ruleResult.rows[0].chargeback_liability_mode,
        allocations:finalAllocations,balanced:netTotal===(ruleResult.rows[0].fee_allocation_mode==="platform"?BigInt(gross):(BigInt(gross)-fee))};
    }catch(e){return reply.code(422).send({error:e.message})}
  });
}
,'')=regexp_replace($3,'-v[0-9]+
      await client.query("update public.zp_allocation_rules set status='active',valid_from=now(),valid_until=null,updated_at=now() where id=$1",[ruleId]);
      await client.query("insert into public.zp_auth_audit(user_id,event_type,metadata) values($1,'allocation_rule_activated',$2::jsonb)",
        [user.id,JSON.stringify({ruleId,version:rule.rows[0].version,productCode:rule.rows[0].product_code})]);
      await client.query("commit");
      return {activated:true,ruleId,version:rule.rows[0].version};
    }catch(error){await client.query("rollback");if(error.code==="23505")return reply.code(409).send({error:"Já existe uma regra ativa para este produto e operação."});throw error}
    finally{client.release()}
  });

  app.post("/api/v1/admin/allocation-rules/:ruleId/simulate",async(request,reply)=>{
    if(!await requireAdmin(pool,request,reply))return;
    const {ruleId}=request.params;
    const gross=String(request.body?.amountMinor??"");
    if(!UUID_RE.test(ruleId)||!/^\d{1,18}$/.test(gross)||BigInt(gross)<=0n)return reply.code(400).send({error:"Regra ou valor bruto inválido."});
    const ruleResult=await pool.query("select * from public.zp_allocation_rules where id=$1",[ruleId]);
    if(!ruleResult.rowCount)return reply.code(404).send({error:"Regra não encontrada."});
    const itemResult=await pool.query("select participant_id,allocation_kind,allocation_value::text,chargeback_liable,position from public.zp_allocation_rule_items where rule_id=$1 order by position",[ruleId]);
    try{
      const allocations=calculateAllocation(ruleResult.rows[0],itemResult.rows,gross);
      const feeMinor=String(request.body?.platformFeeMinor??"0");
      if(!/^\d{1,18}$/.test(feeMinor)||BigInt(feeMinor)>BigInt(gross))return reply.code(400).send({error:"Taxa da plataforma inválida ou maior que o valor bruto."});
      const fee=BigInt(feeMinor);
      const feeShares=new Map();
      if(ruleResult.rows[0].fee_allocation_mode==="proportional"&&fee>0n){
        let assigned=0n;
        const fractions=allocations.map((item,index)=>{
          const numerator=fee*BigInt(item.amountMinor);
          const base=numerator/BigInt(gross);
          const remainder=numerator%BigInt(gross);
          feeShares.set(item.participantId,base);assigned+=base;
          return {participantId:item.participantId,remainder,index};
        });
        fractions.sort((x,y)=>x.remainder===y.remainder?x.index-y.index:(x.remainder>y.remainder?-1:1));
        for(let i=0;assigned<fee&&i<fractions.length;i++,assigned++)
          feeShares.set(fractions[i].participantId,(feeShares.get(fractions[i].participantId)??0n)+1n);
      }else{
        for(const item of allocations)feeShares.set(item.participantId,0n);
      }
      const finalAllocations=allocations.map(item=>{
        const grossShare=BigInt(item.amountMinor),feeShare=feeShares.get(item.participantId)??0n;
        return {...item,grossAmountMinor:grossShare.toString(),feeShareMinor:feeShare.toString(),amountMinor:(grossShare-feeShare).toString()};
      });
      const netTotal=finalAllocations.reduce((sum,item)=>sum+BigInt(item.amountMinor),0n);
      return {ruleId,version:ruleResult.rows[0].version,grossMinor:gross,currency:ruleResult.rows[0].currency,
        platformFeeMinor:fee.toString(),feeAllocationMode:ruleResult.rows[0].fee_allocation_mode,
        feeChargedTo:ruleResult.rows[0].fee_allocation_mode==="platform"?"zailom":"recipients",
        netMinor:netTotal.toString(),chargebackLiabilityMode:ruleResult.rows[0].chargeback_liability_mode,
        allocations:finalAllocations,balanced:netTotal===(ruleResult.rows[0].fee_allocation_mode==="platform"?BigInt(gross):(BigInt(gross)-fee))};
    }catch(e){return reply.code(422).send({error:e.message})}
  });
}
,'') and status='active' and id<>$4 for update",[rule.rows[0].product_id,rule.rows[0].organization_id,rule.rows[0].event_type,ruleId]);
      if(active.rowCount){await client.query("rollback");return reply.code(409).send({error:"Já existe uma versão ativa desta operação. Desative-a antes de ativar a nova versão."})}
      await client.query("update public.zp_allocation_rules set status='active',valid_from=now(),valid_until=null,updated_at=now() where id=$1",[ruleId]);
      await client.query("insert into public.zp_auth_audit(user_id,event_type,metadata) values($1,'allocation_rule_activated',$2::jsonb)",
        [user.id,JSON.stringify({ruleId,version:rule.rows[0].version,productCode:rule.rows[0].product_code})]);
      await client.query("commit");
      return {activated:true,ruleId,version:rule.rows[0].version};
    }catch(error){await client.query("rollback");if(error.code==="23505")return reply.code(409).send({error:"Já existe uma regra ativa para este produto e operação."});throw error}
    finally{client.release()}
  });

  app.post("/api/v1/admin/allocation-rules/:ruleId/simulate",async(request,reply)=>{
    if(!await requireAdmin(pool,request,reply))return;
    const {ruleId}=request.params;
    const gross=String(request.body?.amountMinor??"");
    if(!UUID_RE.test(ruleId)||!/^\d{1,18}$/.test(gross)||BigInt(gross)<=0n)return reply.code(400).send({error:"Regra ou valor bruto inválido."});
    const ruleResult=await pool.query("select * from public.zp_allocation_rules where id=$1",[ruleId]);
    if(!ruleResult.rowCount)return reply.code(404).send({error:"Regra não encontrada."});
    const itemResult=await pool.query("select participant_id,allocation_kind,allocation_value::text,chargeback_liable,position from public.zp_allocation_rule_items where rule_id=$1 order by position",[ruleId]);
    try{
      const allocations=calculateAllocation(ruleResult.rows[0],itemResult.rows,gross);
      const feeMinor=String(request.body?.platformFeeMinor??"0");
      if(!/^\d{1,18}$/.test(feeMinor)||BigInt(feeMinor)>BigInt(gross))return reply.code(400).send({error:"Taxa da plataforma inválida ou maior que o valor bruto."});
      const fee=BigInt(feeMinor);
      const feeShares=new Map();
      if(ruleResult.rows[0].fee_allocation_mode==="proportional"&&fee>0n){
        let assigned=0n;
        const fractions=allocations.map((item,index)=>{
          const numerator=fee*BigInt(item.amountMinor);
          const base=numerator/BigInt(gross);
          const remainder=numerator%BigInt(gross);
          feeShares.set(item.participantId,base);assigned+=base;
          return {participantId:item.participantId,remainder,index};
        });
        fractions.sort((x,y)=>x.remainder===y.remainder?x.index-y.index:(x.remainder>y.remainder?-1:1));
        for(let i=0;assigned<fee&&i<fractions.length;i++,assigned++)
          feeShares.set(fractions[i].participantId,(feeShares.get(fractions[i].participantId)??0n)+1n);
      }else{
        for(const item of allocations)feeShares.set(item.participantId,0n);
      }
      const finalAllocations=allocations.map(item=>{
        const grossShare=BigInt(item.amountMinor),feeShare=feeShares.get(item.participantId)??0n;
        return {...item,grossAmountMinor:grossShare.toString(),feeShareMinor:feeShare.toString(),amountMinor:(grossShare-feeShare).toString()};
      });
      const netTotal=finalAllocations.reduce((sum,item)=>sum+BigInt(item.amountMinor),0n);
      return {ruleId,version:ruleResult.rows[0].version,grossMinor:gross,currency:ruleResult.rows[0].currency,
        platformFeeMinor:fee.toString(),feeAllocationMode:ruleResult.rows[0].fee_allocation_mode,
        feeChargedTo:ruleResult.rows[0].fee_allocation_mode==="platform"?"zailom":"recipients",
        netMinor:netTotal.toString(),chargebackLiabilityMode:ruleResult.rows[0].chargeback_liability_mode,
        allocations:finalAllocations,balanced:netTotal===(ruleResult.rows[0].fee_allocation_mode==="platform"?BigInt(gross):(BigInt(gross)-fee))};
    }catch(e){return reply.code(422).send({error:e.message})}
  });
}
