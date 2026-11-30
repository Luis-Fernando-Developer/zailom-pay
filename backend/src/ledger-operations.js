import { getCurrentUser } from "./auth.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function admin(pool, request, reply) {
  const user = await getCurrentUser(pool, request);
  if (!user) { reply.code(401).send({ error: "Autenticação necessária." }); return null; }
  if (!["superadmin", "admin"].includes(user.role)) { reply.code(403).send({ error: "Permissão insuficiente." }); return null; }
  return user;
}

/**
 * A reversal is a new, balanced transaction with the original directions inverted.
 * The posted source transaction is never edited or deleted.
 */
export async function registerLedgerOperationRoutes(app, pool) {
  app.post("/api/v1/admin/ledger/transactions/:id/reverse", async (request, reply) => {
    const user = await admin(pool, request, reply);
    if (!user) return;
    const originalId = request.params.id;
    if (!UUID_RE.test(originalId)) return reply.code(400).send({ error: "Identificador de transação inválido." });

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const original = await client.query(
        `select id,product_id,organization_id,event_type,status,description
           from public.zp_ledger_transactions where id=$1 for update`,
        [originalId],
      );
      if (!original.rowCount) { await client.query("ROLLBACK"); return reply.code(404).send({ error: "Transação não encontrada." }); }
      if (original.rows[0].status !== "posted") { await client.query("ROLLBACK"); return reply.code(409).send({ error: "Somente transações contabilizadas podem ser estornadas." }); }

      const existing = await client.query(
        "select id,status,created_at from public.zp_ledger_transactions where source_type='ledger_reversal' and source_id=$1 limit 1",
        [originalId],
      );
      if (existing.rowCount) {
        await client.query("COMMIT");
        return { reversal: existing.rows[0], alreadyReversed: true };
      }

      const sourceEntries = await client.query(
        `select account_id,direction,amount_minor,currency,description
           from public.zp_ledger_entries where transaction_id=$1 order by created_at,id`,
        [originalId],
      );
      if (sourceEntries.rowCount < 2) throw new Error("A transação original não possui lançamentos suficientes para estorno.");

      const idempotencyKey = "ledger-reversal:" + originalId;
      const inserted = await client.query(
        `insert into public.zp_ledger_transactions
          (product_id,organization_id,event_type,idempotency_key,source_type,source_id,description,metadata)
         values($1,$2,'ledger.reversal',$3,'ledger_reversal',$4,$5,$6::jsonb)
         on conflict(idempotency_key) do nothing
         returning id,status`,
        [original.rows[0].product_id,original.rows[0].organization_id,idempotencyKey,originalId,
          "Estorno compensatório da transação " + originalId,
          JSON.stringify({ reversalOf: originalId, createdBy: user.id })],
      );
      if (!inserted.rowCount) {
        const duplicate = await client.query("select id,status,created_at from public.zp_ledger_transactions where idempotency_key=$1", [idempotencyKey]);
        await client.query("COMMIT");
        return { reversal: duplicate.rows[0], alreadyReversed: true };
      }
      const reversalId = inserted.rows[0].id;
      for (const entry of sourceEntries.rows) {
        await client.query(
          `insert into public.zp_ledger_entries(transaction_id,account_id,direction,amount_minor,currency,description)
           values($1,$2,$3,$4,$5,$6)`,
          [reversalId,entry.account_id,entry.direction === "debit" ? "credit" : "debit",
            entry.amount_minor,entry.currency,"Estorno: " + (entry.description ?? "lançamento original")],
        );
      }
      const posted = await client.query(
        "update public.zp_ledger_transactions set status='posted' where id=$1 returning id,status,posted_at,created_at",
        [reversalId],
      );
      await client.query(
        "insert into public.zp_auth_audit(user_id,event_type,metadata) values($1,'ledger_transaction_reversed',$2::jsonb)",
        [user.id,JSON.stringify({ originalTransactionId: originalId, reversalTransactionId: reversalId })],
      );
      await client.query("COMMIT");
      return reply.code(201).send({ reversal: posted.rows[0], originalTransactionId: originalId, alreadyReversed: false });
    } catch (error) {
      await client.query("ROLLBACK");
      if (error.message?.includes("transação original")) return reply.code(409).send({ error: error.message });
      throw error;
    } finally { client.release(); }
  });
}
