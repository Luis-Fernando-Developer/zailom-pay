# Z2PAY — ligação real e homologação no sandbox

Modelo confirmado: o cliente paga a cobrança na conta Z2PAY da
plataforma; a divisão (split) vai para recebedores com KYC aprovado
(empresa/autônomo) e para o titular da conta (owner, taxa Zailom);
o saldo de cada recebedor sai por saque para a conta bancária
validada dele, com a chave PIX do mesmo titular conferida no pedido.
Sem KYC aprovado (`status: "active"` na Z2PAY) ninguém é destino de
split nem saca. **Nunca primeiro teste com dinheiro real**: homologar
tudo no sandbox antes de qualquer variável de produção.

Fonte: documentação oficial pública em `docs.z2pay.com` (recebedores,
splits, transações, webhooks, saques, carteiras, contrato do
recebedor). Valores sempre em centavos inteiros.

## Endpoints Z2PAY usados

| Uso | Endpoint |
| --- | --- |
| Criar/vincular recebedor | `POST /recipients` (mínimo: nome, e-mail, documento, tipo; `pixKeyType`/`pixKey` e `phone` opcionais) |
| Consultar recebedor/KYC/contrato | `GET /recipients/:id` |
| Titular da conta (owner) | `GET /recipients/owner` |
| Link KYC efêmero | `POST /recipients/:id/kyc-link` (não persistir) |
| Atualizar chave PIX | `PATCH /recipients/:id` |
| Criar cobrança com split | `POST /transactions` (`payments[].split` inline, `fixed` em centavos, um `liable`, `processingFee`, owner sempre) |
| Consultar transação (polling) | `GET /transactions/:id` |
| Estornar integral | `POST /transactions/:id/refund` `{reason}` obrigatório + `Idempotency-Key`; resposta `{refunds, processResults}` (o `processResults` traz o estado atualizado) |
| Estornar parcial | `POST /payments/:paymentId/refund` `{amount (centavos), reason}` + `Idempotency-Key` (rota documentada de estorno parcial; amount nunca passa do restante do pagamento); resposta singular `{refund, processResult}` |
| Consultar reembolso | `GET /refunds/:id` (reconcilia estorno em processamento) |
| Saldo da carteira | `GET /wallets/owner/:ownerId/balance` (`withdrawableBalance`) |
| Solicitar saque | `POST /withdrawals` `{recipientId, amount, currency:"BRL"}` |
| Cancelar saque | `POST /withdrawals/:id/cancel` |
| Webhook de entrada | `POST /api/v1/webhooks/z2pay` no Pay (envelope `whd_`, `X-Webhook-Signature` HMAC do corpo cru) |

Eventos mapeados: `transaction.paid/refunded/chargeback/canceled/
refused/failed`, `payment.paid/refunded/chargeback`,
`refund.created/approved/processing/awaiting_bank_details/
bank_details_received/invalid_bank_details/ted_processing/refunded/
failed/refused`, `chargeback.lost`, `recipient.approved/refused/
pendency_updated/updated/contract_requested/contract_signed`,
`withdrawal.requested/paid/rejected/failed`.

Limites conhecidos (documentados, sem inventar endpoint):

- **Saque não é para chave PIX avulsa**: a Z2PAY saca para a conta
  bancária validada do recebedor (titularidade confirmada). O Pay
  confere a chave PIX cadastrada do mesmo titular no pedido; o
  destino final é a conta validada. Contrato pendente
  (`contract.signatureRequired`) trava o saque com `409`.
- **Cartão salvo/token**: Tokenizer no navegador gera `tok_` de uso
  único; transação com `customerId`+token salva sozinha, e cobrar o
  salvo é `payments[].creditCard.id` (contrato em
  `docs/booking-contrato.md`). Exige `Z2PAY_COMPANY_ID=comp_...` no
  Pay. **Salvar sem cobrar não valida** (`POST /customers/{cust}/cards`
  não passa pelo gateway; sem pré-autorização/captura documentada),
  então o Pay valida com cobrança de crédito de R$ 1,23 + estorno
  automático e desativa o `crd_` se recusar. Débito tokenizado/salvo
  não é documentado — só `credit_card`. Homologar no sandbox: cartão
  aprovado (`...0000`) salva + estorno `refunded`; cartão de recusa
  (`...1002`) responde `card_validation_refused` e não aparece na
  listagem. Checkout hospedado da Z2PAY usa split
  percentual (soma 100), que perde centavos da divisão fixa — não
  foi usado.
- **Taxa da Z2PAY** é descontada das fatias com `processingFee`
  (todas, proporcionalmente): o líquido de cada recebedor é a fatia
  menos a parte da taxa. `liable` (chargeback) é a empresa, senão o
  autônomo, senão o titular.
- **Taxa Zailom zero**: o owner entra no split com 1 centavo tirado
  da maior fatia (ajuste registrado em
  `metadata.provider_split_adjustment_minor` da cobrança), porque o
  titular é obrigatório em toda opção com split.
- **Estorno (cancelamento pago online)**: Pix/cartão com
  `refund.auto_approve` (padrão) resolvem na própria requisição
  (`refunded`/`failed`); boleto nasce `pending` e pode aguardar dados
  bancários do comprador (`awaiting_bank_details`) — o Pay mantém o
  estorno `processing` com só a parte em estorno retida (não
  sacável; o retido da política continua no saldo) até
  `refund.refunded`/`transaction.refunded` ou a consulta
  `GET /refunds/:id` provar o desfecho; `refund.failed/refused`
  retenta o restante e, no failed definitivo, aplica o já devolvido
  e libera a retenção do resto. Transação sem pagamento estornável
  responde `409` (reconciliado pelo status da transação). **Parcial**
  (retenção % do Booking) vai por `POST /payments/:paymentId/refund`
  com `amount` em centavos; a reversão interna do split é
  proporcional a empresa/autônomo/taxa (maior resto, soma exata) e
  a cobrança segue `paid` com o retido — como a Z2PAY debita cada
  carteira do split num parcial ainda precisa de prova no sandbox
  (item 12 do roteiro); o saque segue limitado também pelo
  `withdrawableBalance` do provedor. Devolução parcial dentro de um
  estorno maior não fecha a linha: nova tentativa pede só o
  restante. Confirmado, a divisão reverte mesmo se o recebedor já
  sacou (saldo negativo compensado por créditos futuros).
- **Liquidação**: saldo interno (divisões pagas − saques − reservas)
  pode estar à frente do `withdrawableBalance` da Z2PAY; o saque
  respeita os dois tetos.
- **Modelo carteira / salário de fixo** (Luis, 2026-12-23): PIX só no
  saque/transferência; saldo na carteira da empresa/autônomo; fixo
  sem carteira, salário sai da carteira da empresa via PIX nas datas
  configuradas no Booking. O Pay guarda a reserva informada pelo
  Booking (`POST /api/v1/recipients/:id/reserves`, migration 017) e o
  saldo disponível já a desconta — saque da empresa só do não
  reservado. **Ponto de execução** `POST .../reserves/:id/execute`:
  a doc Z2PAY lida não tem transferência PIX a terceiro (saque só
  para conta validada do próprio recebedor; transferência só aparece
  em reembolso de boleto), então no provider `z2pay` recusa com
  `503 salary_transfer_not_available`, reserva ativa, nenhum dinheiro
  move; sandbox simulado marca `paid_simulated`. Empresa sem CNPJ:
  recebedor PF da dona (CPF + `personName`) é válido e opera igual.

## Variáveis (só nomes)

Sandbox (homologação):

- `ZAILOM_PAY_CHARGE_PROVIDER=z2pay`
- `Z2PAY_ENABLED=true`
- `Z2PAY_ENVIRONMENT=sandbox`
- `Z2PAY_API_BASE_URL=https://api.sandbox.z2pay.com/v1`
- `Z2PAY_API_KEY` (chave de sandbox da conta Z2PAY)
- `Z2PAY_WEBHOOK_SECRET` (segredo do webhook cadastrado na Z2PAY
  apontando para `https://api-pay.zailom.com/api/v1/webhooks/z2pay`,
  eventos `transaction.*`, `recipient.*`, `withdrawal.*`,
  `refund.*`, `chargeback.*`)
- `BOOKING_WEBHOOK_URL`, `ZAILOM_PAY_WEBHOOK_SECRET` (saída p/ Booking)

Produção (só depois da homologação): `Z2PAY_ENVIRONMENT=production`,
`Z2PAY_API_BASE_URL=https://api.z2pay.com/v1`, chave live em
`Z2PAY_API_KEY`, webhook de produção com segredo próprio e chave de
produto `zpk_live_...` do Booking. O código recusa qualquer mistura
de ambientes (chave test com base de produção etc.).

Escopos da chave de produto do Booking: `payments:write`,
`payments:read`, `recipients:write`, `recipients:read`,
`payouts:write`, `payouts:read`.

## Roteiro sandbox exato

1. Redeploy da stack do Pay; conferir `GET /health` (migrations
   `016`–`019` aplicam no start).
2. Variáveis de sandbox acima na stack; redeploy.
3. Painel do Pay → Integrações → chave do produto **booking**,
   ambiente **sandbox**, escopos acima. Configurar no Booking
   (`ZAILOM_PAY_API_URL`, `ZAILOM_PAY_API_KEY`,
   `ZAILOM_PAY_WEBHOOK_SECRET`).
4. Cadastrar webhook na Z2PAY sandbox para
   `https://api-pay.zailom.com/api/v1/webhooks/z2pay` com o segredo
   de `Z2PAY_WEBHOOK_SECRET` e os eventos listados.
5. Criar recebedor da empresa de teste:
   `POST /api/v1/recipients` com `externalOrganizationId`, nome,
   e-mail, CPF/CNPJ, `personName` se CPF, `pixKey`/`pixKeyType` do
   titular. Guardar o `participantId` e o `kycUrl` retornados — o
   link KYC já vem automático na resposta, sem gerar à mão.
6. Abrir o `kycUrl` retornado e concluir o cadastro no formulário
   (documentos de teste do sandbox
   disparam aprovação/recusa determinística) e aguardar
   `recipient.approved` ou sincronizar
   (`POST /api/v1/recipients/:participantId/sync`) até
   `provider_status: "active"`. Repetir para o autônomo, se houver.
   Conferir também o owner da conta `active`
   (`GET /recipients/owner` na Z2PAY) e contrato assinado se
   `contract_signature_required` vier `true` (link em
   `GET /recipients/:id` → `contract.signUrl`).
7. Antes da cobrança PIX, no dashboard Z2PAY de sandbox
   (Sandbox → Configurações) pôr a liquidação de PIX em `manual`
   (ou `auto` com atraso). O padrão é `instant`: a transação já
   nasce `paid` na criação, sem QR/`pix_payload` para pagar — é
   comportamento do sandbox Z2PAY, não do provider simulado do Pay
   (esse devolve `waiting_payment` + payload fictício marcado) nem
   erro de mapeamento. Valor com centavos `27` também força
   `waiting_payment`; `07` paga após delay e `17` expira.
   Criar cobrança PIX pelo Booking (ou `POST /v1/charges`) com
   `company_account_id`/`autonomous_account_id` = `participantId`
   (ou `rec_...`) de cada recebedor e a divisão fechando o total.
   Esperado: `201` `pending` com `pix_payload` de sandbox; repetir
   com a mesma `Idempotency-Key` devolve a mesma cobrança.
   - Teste negativo: recebedor ainda `pending` → `422
     recipient_kyc_not_approved`, nenhuma cobrança criada.
8. No dashboard de sandbox, "Simular Pagamento" na transação
   aguardando. Esperado: webhook `transaction.paid` →
   cobrança `paid`, fatias da divisão `paid`, webhook
   `charge.paid` entregue ao Booking.
9. Conferir saldo: `GET /api/v1/recipients/:participantId/balance`
   (interno + `provider_balance.withdrawable`).
10. Pedir saque: `POST /api/v1/recipients/:participantId/withdrawals`
    com `Idempotency-Key`, `{amount, pix_key}` da chave cadastrada.
    Esperado: `201` `requested` (ou `paid`), taxa/líquido da Z2PAY;
    webhook `withdrawal.paid` fecha o status. Repetir a mesma chave
    devolve o mesmo saque.
    - Negativos: valor acima do saldo → `422 insufficient_balance`;
      chave de outro titular → `422 pix_key_mismatch`; sem KYC →
      `422 recipient_kyc_not_approved`.
11. Reserva de salário: `POST /api/v1/recipients/:id/reserves` com
    `purpose:"salary"`, beneficiário e `scheduled_date`; conferir
    `available` caindo e saque acima do não reservado recusando
    (`422 insufficient_balance`). Execute no provider z2pay recusa
    `503 salary_transfer_not_available` (reserva segue ativa); no
    sandbox simulado, `paid_simulated`.
12. Estornar a cobrança (`POST /v1/charges/:id/refund`). Esperado:
    divisão `reversed`, saldo cai (pode negativar se já sacou),
    webhook `charge.refunded` ao Booking. Estorno pendente (boleto)
    responde `refund_pending: true` e fecha pelo webhook. Repetir
    com **parcial** (`amount` = metade, `Idempotency-Key` nova) numa
    cobrança paga com split empresa/autônomo/taxa: esperado
    `refund.is_partial`, cobrança segue `paid`, saldos revertem só a
    metade proporcional de cada fatia (retido sacável), webhook
    `charge.partially_refunded`; conferir na Z2PAY quanto cada
    carteira foi debitada pelo parcial e registrar aqui se divergir
    do proporcional interno. Segundo parcial do restante fecha
    `refunded`.
13. Só com tudo acima verde no sandbox, repetir a configuração em
    produção (variáveis de produção) — primeiro valor real pequeno,
    com recebedores reais aprovados e contrato assinado.
