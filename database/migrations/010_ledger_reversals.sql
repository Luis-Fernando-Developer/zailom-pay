-- Compensating entries are represented by new transactions; source postings remain immutable.
create unique index if not exists zp_ledger_one_reversal_per_source
  on public.zp_ledger_transactions(source_id)
  where source_type='ledger_reversal';
