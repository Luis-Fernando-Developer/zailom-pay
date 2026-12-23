import { createHash, randomBytes } from "node:crypto";
import { getCurrentUser } from "./auth.js";
import { z2payRequest } from "./providers/z2pay.js";

const allowedScopes = new Set([
  "payments:read","payments:write",
  "recipients:read","recipients:write",
  "splits:read","splits:write",
  "wallets:read","payouts:read","payouts:write",
  "anticipations:read","anticipations:write",
  "webhooks:read"
]);
const products = new Set(["booking","flow","orbit","other"]);

async function requireAdmin(pool, request, reply) {
  const user = await getCurrentUser(pool, request);
  if (!user) { reply.code(401).send({error:"Autenticação necessária."}); return null; }
  if (!["superadmin","admin"].includes(user.role)) { reply.code(403).send({error:"Permissão insuficiente."}); return null; }
  return user;
}

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export async function authenticateProductApiKey(pool, request, reply, requiredScope, errorShape = "legacy") {
  // errorShape "contract": { error: { code, message } } (contrato Booking).
  const fail = (status, code, message, extra = {}) => errorShape === "contract"
    ? reply.code(status).send({ error: { code, message } })
    : reply.code(status).send({ error: message, ...extra });
  const header = request.headers.authorization ?? "";
  const match = /^Bearer (zpk_(?:test|live)_[A-Za-z0-9_-]{32,})$/.exec(header);
  if (!match) {
    fail(401, "unauthorized", "Credencial de integração ausente ou inválida.");
    return null;
  }
  const keyHash = sha256(match[1]);
  const result = await pool.query(`
    select k.id,k.environment,k.scopes,k.status,k.expires_at,
           p.id as product_id,p.code as product_code
      from public.zp_product_api_keys k
      join public.zp_products p on p.id=k.product_id
     where k.key_hash=$1 and k.status='active' and p.active=true
       and (k.expires_at is null or k.expires_at>now())
     limit 1
  `, [keyHash]);
  if (!result.rowCount) {
    fail(401, "unauthorized", "Credencial de integração inválida, revogada ou expirada.");
    return null;
  }
  const key = result.rows[0];
  if (requiredScope && !key.scopes.includes(requiredScope)) {
    fail(403, "forbidden", "A credencial não possui a permissão necessária.", { requiredScope });
    return null;
  }
  request.zailomProduct = {
    id:key.product_id,
    code:key.product_code,
    environment:key.environment,
    scopes:key.scopes,
    apiKeyId:key.id
  };
  await pool.query("update public.zp_product_api_keys set last_used_at=now() where id=$1", [key.id]);
  return request.zailomProduct;
}

export async function registerIntegrationRoutes(app, pool) {
  app.post("/api/v1/admin/integrations/z2pay/connection-check", async (request, reply) => {
    if (!await requireAdmin(pool, request, reply)) return;
    if (process.env.Z2PAY_ENVIRONMENT !== "sandbox")
      return reply.code(409).send({ error: "O teste de conexão está restrito ao sandbox." });
    if (process.env.Z2PAY_ENABLED !== "true")
      return reply.code(503).send({ error: "Habilite a integração Z2PAY no ambiente do backend para testar a conexão." });

    try {
      const response = await z2payRequest({
        method: "GET",
        path: "/transactions?page=1&limit=1"
      });
      return {
        connected: true,
        authenticated: true,
        environment: "sandbox",
        providerHttpStatus: response.status,
        note: "Conexão autenticada. Nenhuma cobrança ou movimentação financeira foi criada."
      };
    } catch (error) {
      request.log.warn({ code: error.code, status: error.status }, "Z2PAY sandbox connection check failed");
      return reply.code(error.status === 401 ? 401 : 502).send({
        connected: false,
        authenticated: error.status === 401 ? false : null,
        environment: "sandbox",
        providerHttpStatus: error.status ?? null,
        code: error.code ?? "Z2PAY_CONNECTION_FAILED",
        error: error.status === 401
          ? "A Z2PAY recusou a credencial. Confira a API Key e o formato de autenticação."
          : "Não foi possível concluir o teste de conexão com a Z2PAY."
      });
    }
  });

  app.get("/api/v1/admin/integrations/status", async (request, reply) => {
    if (!await requireAdmin(pool, request, reply)) return;
    const [keys, connections] = await Promise.all([
      pool.query(`select p.code as product_code,k.environment,k.status,count(*)::int as total
        from public.zp_product_api_keys k join public.zp_products p on p.id=k.product_id
        group by p.code,k.environment,k.status order by p.code,k.environment,k.status`),
      pool.query("select provider_code,environment,enabled,account_reference,updated_at from public.zp_provider_connections order by provider_code,environment")
    ]);
    const apiBaseUrl = process.env.Z2PAY_API_BASE_URL ?? "";
    return {
      products: keys.rows,
      providers: [{
        code:"z2pay",
        environment:process.env.Z2PAY_ENVIRONMENT ?? "sandbox",
        enabled:process.env.Z2PAY_ENABLED === "true",
        credentialsConfigured:Boolean(process.env.Z2PAY_API_KEY && apiBaseUrl),
        apiBaseConfigured:Boolean(apiBaseUrl),
        webhookSecretConfigured:Boolean(process.env.Z2PAY_WEBHOOK_SECRET),
        liveMoneyMovementEnabled:process.env.Z2PAY_ENABLED === "true" && (process.env.Z2PAY_ENVIRONMENT ?? "sandbox") === "production"
      }],
      connections:connections.rows,
      note:"A presença das credenciais não habilita movimentações. A integração permanece bloqueada até os fluxos e webhooks serem testados no sandbox."
    };
  });

  app.get("/api/v1/admin/integrations/z2pay/events", async (request, reply) => {
    if (!await requireAdmin(pool, request, reply)) return;
    const result = await pool.query(`
      select id,external_event_id,event_type,received_at,processed_at,processing_error
        from public.zp_provider_events
       where provider_code='z2pay'
       order by received_at desc
       limit 100
    `);
    return {events:result.rows};
  });

  app.get("/api/v1/admin/integrations/product-keys", async (request, reply) => {
    if (!await requireAdmin(pool, request, reply)) return;
    const result = await pool.query(`
      select k.id,p.code as product_code,k.name,k.environment,k.key_prefix,k.scopes,
             k.status,k.expires_at,k.last_used_at,k.created_at,k.revoked_at
        from public.zp_product_api_keys k join public.zp_products p on p.id=k.product_id
       order by k.created_at desc limit 250
    `);
    return {keys:result.rows};
  });

  app.post("/api/v1/admin/integrations/product-keys", async (request, reply) => {
    const user = await requireAdmin(pool, request, reply);
    if (!user) return;
    const body = request.body ?? {};
    const productCode = body.productCode;
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const environment = body.environment ?? "sandbox";
    const scopes = body.scopes;
    if (!products.has(productCode) || name.length < 2 || name.length > 100)
      return reply.code(400).send({error:"Informe produto e nome válido para a credencial."});
    if (!["sandbox","production"].includes(environment))
      return reply.code(400).send({error:"Ambiente inválido."});
    if (!Array.isArray(scopes) || !scopes.length || scopes.length > allowedScopes.size ||
        scopes.some(scope => !allowedScopes.has(scope)) || new Set(scopes).size !== scopes.length)
      return reply.code(400).send({error:"Informe permissões válidas e sem duplicidade."});
    const token = `zpk_${environment === "production" ? "live" : "test"}_${randomBytes(32).toString("base64url")}`;
    const prefix = token.slice(0, 18);
    const result = await pool.query(`
      insert into public.zp_product_api_keys
        (product_id,name,environment,key_prefix,key_hash,scopes,created_by)
      select id,$2,$3,$4,$5,$6,$7 from public.zp_products where code=$1
      returning id,environment,scopes,created_at
    `, [productCode,name,environment,prefix,sha256(token),scopes,user.id]);
    if (!result.rowCount) return reply.code(404).send({error:"Produto não encontrado."});
    await pool.query(
      "insert into public.zp_auth_audit(user_id,event_type,metadata) values($1,'product_api_key_created',$2::jsonb)",
      [user.id,JSON.stringify({keyId:result.rows[0].id,productCode,environment,scopes})]
    );
    return reply.code(201).send({
      key:{...result.rows[0],productCode,name,prefix},
      secret:token,
      warning:"Copie esta credencial agora. O segredo completo não será exibido novamente."
    });
  });

  app.delete("/api/v1/admin/integrations/product-keys/:id", async (request, reply) => {
    const user = await requireAdmin(pool, request, reply);
    if (!user) return;
    const {id}=request.params;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))
      return reply.code(400).send({error:"Identificador inválido."});
    const result = await pool.query(`
      update public.zp_product_api_keys set status='revoked',revoked_at=now()
       where id=$1 and status='active' returning id
    `, [id]);
    if (!result.rowCount) return reply.code(404).send({error:"Credencial ativa não encontrada."});
    await pool.query(
      "insert into public.zp_auth_audit(user_id,event_type,metadata) values($1,'product_api_key_revoked',$2::jsonb)",
      [user.id,JSON.stringify({keyId:id})]
    );
    return {revoked:true,id};
  });

  app.get("/api/v1/integrations/me", async (request, reply) => {
    const product = await authenticateProductApiKey(pool,request,reply,null);
    if (!product) return;
    return {authenticated:true,product:{code:product.code,environment:product.environment},scopes:product.scopes};
  });
}
