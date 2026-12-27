-- Zailom Pay: tipo do cartão salvo. Só crédito é salvo/cobrado online
-- (Z2PAY não documenta débito tokenizado/salvo); débito só no local,
-- na maquininha da empresa. Linhas existentes são crédito por
-- construção (validação R$ 1,23 é transação credit_card).
-- Aplicada automaticamente na inicialização (lista em index.js).

alter table public.zp_saved_cards
  add column if not exists card_type text not null default 'credit'
    check (card_type in ('credit','debit'));

update public.zp_saved_cards set card_type = 'credit'
 where card_type is null or card_type not in ('credit','debit');

comment on column public.zp_saved_cards.card_type is
  'credit = salvo/usável online; debit nunca é salvo nem cobrado online (só local/maquininha).';
