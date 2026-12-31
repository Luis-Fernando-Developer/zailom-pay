# Zailom Pay × Zailom Booking — contrato implementado

Lado do Pay do contrato descrito no Booking em `docs/zailom-pay-contrato.md`
(decisão de Luis em 2026-12-16: pagamentos dos clientes pelo Zailom Pay,
split entre recebedores KYC aprovados com saldo e saque para a chave
PIX/conta do mesmo titular, assinatura das empresas
continua no Asaas — fora daqui).

## Rotas

Autenticação: `Authorization: Bearer <chave de produto>` — a chave já
existente do painel `/panel/integracoes` (produto `booking`, escopos
`payments:write` e `payments:read`). No Booking ela é o secret
`ZAILOM_PAY_API_KEY`; a base é `ZAILOM_PAY_API_URL`
(ex.: `https://api-pay.zailom.com`). Erros: `{ "error": { "code", "message" } }`
com mensagem clara para o cliente final.

- `POST /v1/charges` — cria a cobrança. Header `Idempotency-Key`
  (= `external_reference`, ex.: `booking-<uuid>`): repetir com o mesmo
  conteúdo devolve a mesma cobrança (`200`); mesmo identificador com
  conteúdo diferente é `409`. Corpo: `external_reference`, `amount`,
  `currency: "BRL"`, `method` (`PIX`/`CREDIT_CARD`/`DEBIT_CARD`/`BOLETO`),
  `description`, `payer {name,email,phone,cpf_cnpj}`,
  `recipients {company_account_id, autonomous_account_id, company_pix_key,
  autonomous_pix_key}`, `split {autonomous_amount, company_amount,
  zailom_fee_amount, autonomous_share_pct}` (soma = total, senão `400`),
  `return_url`, `metadata {company_id,booking_id,employee_id}`.
  Resposta `201`: `{id, external_reference, status, amount, currency,
  method, checkout_url, pix_qr_code, pix_payload, bank_slip_url, paid_at,
  created_at}` — sem chave PIX nem dados do pagador.
  **Sem destino de repasse, bloqueia**: parte da empresa > 0 sem
  `company_pix_key`/`company_account_id` → `422 company_pix_key_missing`;
  idem autônomo → `422 autonomous_pix_key_missing`. Nunca reter dinheiro.
- `GET /v1/charges/{id}` — mesma forma (polling do checkout).
  Status: `pending`, `paid`, `refunded`, `charged_back`, `cancelled`,
  `expired`, `failed`.
- **Estorno integral ou parcial do cancelamento pago online**
  (Pix/cartão/boleto, migrações `022_charge_refunds`,
  `023_refund_retry`, `025_partial_refunds`):
  `POST /v1/charges/{id}/refund` (escopo `payments:write`), onde
  `{id}` é o uuid da cobrança no Pay, o `txn_...`/`pay_...` da Z2PAY
  ou a `external_reference`; ou `POST /v1/refunds` com
  `{charge_id|payment_id|provider_charge_id|external_reference,
  reason?, amount?}` no corpo. Enviar `Idempotency-Key` estável do
  cancelamento (header ou `idempotency_key`): repetir com a mesma
  chave devolve a mesma tentativa sem duplicar no provedor; mesma
  chave com dados diferentes →
  `409 idempotency_conflict`; sem chave, o Pay deriva uma estável da
  cobrança. **Retry após `failed` pede chave nova** — o Booking deriva
  `booking-refund:{booking}:{pagamento}:{tentativa}` da contagem
  persistida; havendo estorno vivo (`processing`) ou cobrança já
  `refunded`, a chave nova devolve o existente sem duplicar (já
  estornada = HTTP 200 `refunded`, sem `already_refunded`).
  `amount` em **reais**: omitido estorna o **restante** ainda não
  devolvido; menor que o restante é **estorno parcial** (retenção
  % da política de cancelamento da empresa — ex.: `amount: 50` numa
  cobrança de R$ 100 devolve R$ 50 e retém R$ 50); maior que o
  restante → `422 refund_amount_exceeds_remaining` com o restante
  na mensagem, nada devolvido. Parcial que não fecha o restante
  **exige** `Idempotency-Key` estável (sem chave →
  `400 idempotency_key_required`, para repetir sem devolver em
  dobro). Parciais sucessivos são aceitos até o total, um
  `processing` por vez: outro valor durante um estorno em
  andamento → `409 refund_in_progress` (nunca aceite silencioso
  de valor diferente). A reversão do split é **proporcional a
  todas as fatias** (empresa, autônomo e taxa Zailom), pelo maior
  resto em centavos, soma exata: R$ 100 dividido 20/70/10 com
  estorno de R$ 50 reverte 10/35/5 e retém 10/35/5 nos saldos.
  (Regra neutra enquanto o Booking não decide se a retenção —
  compensação do horário — vai só para a empresa; se decidir,
  muda só a alocação interna, não este contrato.) Resposta =
  cobrança + `refund {id, charge_id, status, amount, is_partial,
  completes_refund, charge_amount, refunded_amount,
  total_refunded_amount (acumulado), remaining_amount,
  split_reversal [{beneficiary_type, amount, retained_amount}],
  provider_refund_ids, failure_code, message (português), attempts,
  requested_at, completed_at}` + `refund_status`/`refund_pending`/
  `total_refunded_amount`/`remaining_amount`/`message`. Status real: `refunded` (HTTP 200, só com prova do
  provedor), `processing` (HTTP 202) ou `failed` (HTTP 422, com
  `error {code, message}` e o `refund` no corpo — nada foi devolvido;
  tentar de novo pede chave nova). **Retry automático do Pay
  (migração `023_refund_retry`)**: desfecho ambíguo/transitório do
  provedor (rede, 5xx, 429, 400/404/409/422 sem prova terminal,
  resposta vazia, mistura failed+processing) nunca vira `failed`
  definitivo — fica `processing` com saldo retido e o worker do Pay
  retenta na mesma linha/chave (reconcilia antes de re-POST, backoff
  30s/1m/2m/5m/15m/30m/1h com jitter, respeitando `Retry-After`;
  teto de 24h, depois fila manual sem liberar o saldo). `failed`
  terminal do provedor também retenta até 3x espaçado antes de
  declarar `failed`. Ou seja: `processing` pode fechar sozinho em
  `refunded`/`failed` sem nova chamada do Booking — polling/webhook
  seguem valendo; replay com a mesma chave devolve a linha atual
  (inclusive `refunded` se já fechou). `refund` traz ainda
  `next_attempt_at` e `manual_review`. Consulta:
  `GET /v1/charges/{id}/refund` ou `GET /v1/refunds/{refund_id|rfd_...}`
  (escopo `payments:read`, HTTP 200, reconcilia com o provedor) e
  `GET /v1/charges/{id}` também traz `refund`/`refund_status`.
  Saldo: desde o pedido **só a parte em estorno** fica retida
  (não sacável; saldo devolve `refund_pending_split` e
  `refunded_split` do já revertido) — o retido da política continua
  no saldo sacável de cada fatia. Confirmado, a parte proporcional
  reverte (quem já sacou fica com saldo negativo, compensado por
  créditos futuros e com saque/reserva novos bloqueados); falha
  definitiva aplica ao split qualquer parte já devolvida pelo
  provedor e libera a retenção do restante. Integral confirmado
  fecha a cobrança (`refunded`, fatias `reversed`) com webhook
  `charge.refunded`; **parcial confirmado mantém a cobrança
  `paid`** com o retido e dispara webhook
  `charge.partially_refunded` (envelope `charge.*` +
  `refund` completo) — o Booking **não** deve marcar a cobrança
  como estornada nesse evento, só registrar o parcial
  (`refund.total_refunded_amount`/`remaining_amount`). Cobrança
  não paga → `409 invalid_transition` com a situação em português.
  Depois de um parcial confirmado (ou com retenção parcial em
  andamento) a realocação de split é recusada
  (`409 split_reallocation_not_allowed`).
- **Realocação de split** (migração `024_charge_split_reallocations`):
  `POST /v1/charges/{id}/reallocate-split` (escopo `payments:write`;
  `{id}` = uuid do Pay, `txn_...`/`pay_...` ou `external_reference`)
  com `{idempotency_key, company:{participant_id, recipient_id,
  amount}, autonomous:{participant_id, recipient_id, amount}|null}`,
  `amount` em **reais**. Ajusta atomicamente só as fatias
  empresa/profissional de `zp_charge_split_entries`: a taxa Zailom
  atual não muda e empresa + profissional + taxa precisam somar o
  total (senão `400 split_mismatch`); lado zerado/`autonomous:null`
  apaga a fatia. Só cobrança `pending`/`paid` (outra situação →
  `409 split_reallocation_not_allowed`); quem recebe > 0 precisa de
  `participant_id`+`recipient_id` do mesmo recebedor do produto
  (`404 recipient_not_found`/`422 recipient_mismatch`) com KYC
  aprovado com prova no ambiente da cobrança
  (`422 recipient_kyc_not_approved`). Fatia em `refund_pending`
  (estorno em andamento) preserva o hold. Mesma chave + mesmo
  conteúdo = replay `200` com `reallocation.replayed:true` e a
  auditoria original, mesmo se a cobrança já mudou de status depois;
  mesma chave + conteúdo diferente → `409 idempotency_conflict`.
  Resposta `200`: cobrança + `split`/`previous_split`
  (`{company, autonomous, zailom_fee}` em reais, com
  `participant_id`/`recipient_id`) + `reallocation {id,
  idempotency_key, replayed, created_at}` + `message`. Saldo de quem
  já sacou e perdeu parte pode ficar **negativo** (compensado por
  créditos futuros; saque/reserva novos seguem bloqueados sem saldo
  livre). A realocação é do saldo interno do Pay: não move carteira
  na Z2PAY (o split do provedor é o da criação da transação) e o
  saque continua limitado também pelo saldo sacável do recebedor no
  provedor.
- `GET /api/v1/admin/charges` — visão do painel (sessão admin): cobrança,
  divisão por beneficiário e status de cada repasse.
- Recebedores (chave de produto, escopos `recipients:write/read`):
  `POST /api/v1/recipients` (cria/vincula; aceita `pixKey`/`pixKeyType`
  e `phone`), `GET /api/v1/recipients/{participantId}` (KYC,
  `provider_status`, contrato, chave cadastrada),
  `POST /api/v1/recipients/{participantId}/kyc-link` (link efêmero,
  nunca persistido), `POST /api/v1/recipients/{participantId}/sync`.
  **Link KYC automático**: criar/atualizar (`POST /api/v1/recipients`)
  e sincronizar já devolvem `kycUrl` + `kycUrlExpiresAt` (também em
  `recipient.kycUrl`) quando ainda não aprovado — o Booking apresenta
  esse link ao titular, sem etapa manual de gerar link. Se a geração
  falhar, vem `kycLinkError {code,message}` específico e o cadastro
  continua válido; atualizar de novo gera outro link.
  `company_account_id`/`autonomous_account_id` da cobrança são o
  `participantId` (ou o `rec_...`) do recebedor. Mesmo CPF/CNPJ em
  papéis diferentes (empresa no CPF do dono, sócio, autônomo)
  reaproveita organização, recebedor Z2PAY e KYC do titular **no mesmo
  ambiente**, mantendo participante/saldo separados por papel
  (`reusedSameHolder: true`). **KYC aprovado só com prova**: webhook
  assinado ou sync da Z2PAY provando `status:"active"` com análise
  encerrada e sem pendência bloqueante, registrado em
  `kycApproved`/`kycVerifiedAt`/`kycVerificationSource`
  (`z2pay_webhook`|`z2pay_sync`)/`kycEnvironment`. Aprovação manual,
  de painel, de provedor genérico ou simulada em sandbox nunca aprova
  recebedor real; prova de sandbox não vale em produção (nem o
  contrário). **Dados travados**: depois do envio à Z2PAY/aprovação,
  documento, nome do titular, e-mail, telefone e chave PIX não mudam
  pelo produto — reenvio igual é idempotente, mudança retorna
  `409 recipient_data_locked` com `fields` (só nomes de campo);
  alteração só via suporte/admin auditado (`supportReason`), que
  invalida a prova até novo sync. Chave PIX
  CPF/CNPJ tem tipo derivado dos dígitos e precisa ser o documento
  do titular.
- Saldo/saque (escopos `recipients:read`, `payouts:write/read`):
  `GET /api/v1/recipients/{participantId}/balance`,
  `POST /api/v1/recipients/{participantId}/withdrawals`
  (`Idempotency-Key` obrigatório; `{amount, pix_key, pix_key_type?}`),
  `GET .../withdrawals`, `POST .../withdrawals/{id}/cancel`.
  Travas: KYC aprovado **com prova no ambiente do produto**, saldo
  disponível **não reservado** e chave PIX do mesmo titular. O
  `{participantId}` do saldo/saque/reserva aceita também `rec_...` ou
  `externalOrganizationId` do produto. **Saldo nunca é erro genérico**:
  recebedor sem cadastro/KYC aprovado retorna `200` com valores
  zerados e `balance_status`
  (`recipient_not_onboarded`|`recipient_kyc_not_approved`) +
  `balance_message`; identificador desconhecido é
  `404 recipient_not_found`; falha da carteira Z2PAY vem em
  `provider_balance_error {code,message}` mantendo o saldo interno;
  falha interna é `503 balance_unavailable`.
- **Modelo carteira** (Luis, 2026-12-23): PIX só no saque/transferência;
  o saldo fica na carteira da empresa/autônomo (divisões pagas).
  Funcionário fixo **não tem carteira**: o salário sai da carteira da
  empresa via PIX nas datas configuradas no Booking. O Booking informa
  a reserva ao Pay — `POST /api/v1/recipients/{participantId}/reserves`
  (`Idempotency-Key`; `{amount, purpose:"salary", scheduled_date,
  external_reference, beneficiary:{name, document, pix_key,
  pix_key_type}}`), `GET .../reserves`,
  `POST .../reserves/{id}/release` e o ponto de execução
  `POST .../reserves/{id}/execute`. O saldo (`available`) já desconta
  reserva ativa (`reserved`, `gross_available` também retornam) e o
  saque da empresa só sai do não reservado. **Execução do salário:**
  a documentação Z2PAY não cobre transferência PIX a terceiro (saque
  só para a conta validada do próprio recebedor), então no provider
  `z2pay` o execute recusa com `503 salary_transfer_not_available` e
  a reserva permanece ativa, sem mover dinheiro; no sandbox simulado
  marca `paid_simulated`. Destrava quando houver endpoint/contrato de
  transferência a terceiro na Z2PAY.
- **Empresa sem CNPJ**: recebedor pessoa física da dona é válido —
  `POST /api/v1/recipients` com CPF em `taxId`, nome civil em
  `personName` (nome da empresa vai em `displayName`/`legalName`),
  chave PIX da titular; resposta traz `documentType:"individual"`.
  Carteira, split, reserva e saque funcionam igual.

A divisão nasce congelada na criação em `zp_charge_split_entries`
(uma linha por beneficiário com parte > 0: `pending → paid → reversed`)
e só muda pela realocação auditada acima (024), sem tocar a taxa.
Migrações `015`–`020` (a `019_kyc_proof_recipient_lock` rebaixa
aprovado sem prova, trava dados e cria a auditoria), aplicadas
automaticamente na inicialização da API — basta o redeploy da stack.

## Cartão salvo (Tokenizer Z2PAY)

PAN/CVV só no navegador do cliente, direto no Tokenizer da Z2PAY; o
Booking/Pay só veem o `tok_` de uso único (24h) ou o `crd_` salvo.
Token nunca é gravado nem logado; respostas sempre mascaradas
`{id, brand, last4, holder_name, exp_month, exp_year, status}`.

- `GET /v1/payment-methods/tokenizer-config` (escopo `payments:read`)
  → `{company_id, environment, api_base_url}` p/ configurar o SDK no
  navegador (`api_base_url` sem `/v1`, como o SDK pede). Sem
  `Z2PAY_COMPANY_ID` no Pay: `503 tokenizer_not_configured` com
  mensagem em português.
- `POST /v1/customers/{externalId}/cards` (`payments:write`)
  `{token, payer {name,email,phone,cpf_cnpj}}` → `201 {card, cards,
  validation}`. **Valida de verdade antes de salvar**: a Z2PAY não
  tem pré-autorização/captura e o `POST /customers/{cust}/cards` dela
  salva sem passar pelo gateway, então o Pay cobra **R$ 1,23** de
  crédito (`customerId`+token, sem split) e **estorna
  automaticamente** na sequência — mesmo valor/mecanismo que a Z2PAY
  usa p/ validar cartão novo em assinatura. Aprovado →
  `validation {amount_minor:123, refunded, refund_pending, message}`;
  recusado → `422 card_validation_refused`, o `crd_` recém-criado é
  desativado e **nada fica salvo nem é cobrado**. Estorno não
  confirmado → `502 card_validation_refund_failed` (cartão válido
  salvo, mensagem manda não recadastrar). A tela deve avisar antes:
  `tokenizer-config` traz `card_validation {amount_minor, message}`.
  Só **crédito**: débito tokenizado/salvo não é documentado na Z2PAY
  (`paymentMethod` só `credit_card`). `card_type:"debit"` no corpo,
  `method:"DEBIT_CARD"` na cobrança ou cartão salvo de débito recusam
  `422 debit_card_not_supported` com a explicação de que débito só no
  local, na maquininha da empresa (online: crédito/PIX/boleto).
  `card_type:"credit"` é persistido em `zp_saved_cards` (migration
  021; linhas antigas são crédito por construção) e devolvido em todo
  cartão mascarado. `card_validation` traz `card_type:"credit"` e
  `debit_supported:false`; a tela mostra `card_validation.message`
  antes de salvar e `validation.message` como resultado.
- `GET /v1/customers/{externalId}/cards` (`payments:read`) →
  `{cards:[...]}` (`[]` se o cliente ainda não tem cadastro).
- `DELETE /v1/customers/{externalId}/cards/{cardId}` (`payments:write`)
  → `{deleted:true, card}` desativado; repetir é idempotente; cartão
  de outro cliente é `404 saved_card_not_found`.
- Cobrança: `POST /v1/charges` com `method:"CREDIT_CARD"` e
  `card {token, card_id, save, card_type:"credit", external_customer_id}` (token xor
  card_id). `save:true` + token manda `customerId` + token na
  transação e a Z2PAY materializa o `crd_`; token sem `save` cobra
  uma vez e não salva; `card_id` cobra o salvo
  (`payments[].creditCard.id`) após validar o dono. Resposta da
  cobrança traz `saved_card` mascarado (ou `null`); `save:true` com
  cobrança recusada desativa o `crd_` novo e devolve
  `saved_card: null` (cartão inválido não fica salvo). Cartão decide na
  hora: aprovado/recusado já transiciona a cobrança (divisão+webhook).
  Retry da mesma cobrança com `tok_` novo é replay idempotente.
- Mapping cliente/cartão: migration `020_payment_customers_saved_cards`
  (produto+ambiente; documento/e-mail só como hash). No provider
  simulado `sandbox`, cartão é fictício e nenhum `crd_` real nasce —
  cartão de verdade exige provider `z2pay` (sandbox Z2PAY primeiro).

## Webhook para o Booking

Destino: env `BOOKING_WEBHOOK_URL`
(`{SUPABASE_URL}/functions/v1/zailom-pay-webhook`). Assinatura:
`x-zailom-pay-signature: sha256=<HMAC-SHA256 do corpo cru>` com
`ZAILOM_PAY_WEBHOOK_SECRET` — **o mesmo valor** do secret homônimo no
Booking. Corpo: `{id (único, evt_...), type, charge {id,
external_reference, status, amount, paid_at}}`, tipos `charge.paid`,
`charge.refunded`, `charge.cancelled`, `charge.failed` e
`charge.partially_refunded` (estorno parcial confirmado: cobrança
segue `paid`, corpo traz também `refund` com `amount`,
`total_refunded_amount`, `remaining_amount` e `split_reversal` —
tratar como devolução parcial, nunca como estorno integral).
A entrega é gravada em outbox (`zp_webhook_deliveries`) na mesma
transação da mudança de status; `200` = recebido, outro código/erro de
rede = retry com backoff (worker a cada 30s, até 12 tentativas).
Reenvio do mesmo `id` é seguro: o Booking deduplica.

## Provedor: sandbox ou Z2PAY real

Env `ZAILOM_PAY_CHARGE_PROVIDER`:

- `sandbox` (padrão): determinístico, **sem dinheiro real**. PIX devolve
  `pix_payload` fictício marcado `SANDBOX-PIX-...`; cartão/boleto devolvem
  `checkout_url` para a página sandbox do próprio Pay
  (`GET /v1/charges/{id}/checkout?token=...`, botão "Simular pagamento
  aprovado"). Também dá para simular por API:
  `POST /v1/charges/{id}/simulate {"status":"paid"|"refunded"|"cancelled"|"failed"}`
  (chave de produto). No pagamento simulado as fatias da divisão viram
  `paid` (simulado), o saldo do recebedor credita e o webhook assinado é
  disparado de verdade. Saque sandbox marca `paid` simulado. **Trava**:
  sandbox só aceita chave de ambiente sandbox (`zpk_test_...`).
- `z2pay`: gateway real conforme `docs.z2pay.com` — ver
  `docs/z2pay-homologacao.md` (endpoints, limites e roteiro sandbox).
  Cliente paga `POST /transactions` na conta Z2PAY da plataforma com
  split inline em centavos entre recebedores `active` (KYC aprovado) e
  o titular (owner); webhook da Z2PAY transiciona a cobrança, confirma
  as fatias e dispara o webhook de saída; estorno via
  `POST /transactions/:id/refund`; saque via `POST /withdrawals` para a
  conta bancária validada do recebedor. Sandbox:
  `Z2PAY_ENVIRONMENT=sandbox` + `https://api.sandbox.z2pay.com/v1`;
  produção só com `Z2PAY_ENVIRONMENT=production` + provider `z2pay` +
  `https://api.z2pay.com/v1`. Mistura de ambientes é recusada.
  Cartão de crédito vai pelo Tokenizer/cartão salvo (abaixo); débito
  online recusa (`422 debit_card_not_supported`) — débito só no
  local, na maquininha da empresa.

A divisão nasce congelada na criação em `zp_charge_split_entries` (uma
linha por beneficiário, ligada ao participante; `pending → paid →
refund_pending → reversed`, ou de volta a `paid` se o estorno falhar;
no parcial a fatia segue `paid` com `refunded_amount_minor`/
`refund_pending_amount_minor` parciais — saldo sacável é
`amount - revertido - retido em estorno`) e só muda pela realocação
auditada (024), sem tocar a taxa e nunca depois de parcial confirmado.
Migrações `015_booking_charges`, `022_charge_refunds`, `023_refund_retry`,
`024_charge_split_reallocations`, `025_partial_refunds` e
`016_z2pay_recipients_balance_withdrawals` e
`017_recipient_reserves_salary`, aplicadas no start.

## Segredos a criar (só nomes; nenhum valor no Git)

No Pay (variáveis da stack no Portainer):

- `ZAILOM_PAY_CHARGE_PROVIDER=sandbox` (depois `z2pay`, ver docs/z2pay-homologacao.md)
- `BOOKING_WEBHOOK_URL=https://<projeto>.supabase.co/functions/v1/zailom-pay-webhook`
- `ZAILOM_PAY_WEBHOOK_SECRET=<segredo forte gerado uma vez>`
- (já existentes) `Z2PAY_ENABLED`, `Z2PAY_ENVIRONMENT`,
  `Z2PAY_API_BASE_URL`, `Z2PAY_API_KEY`, `Z2PAY_WEBHOOK_SECRET`
- `Z2PAY_COMPANY_ID=comp_...` (company pública do Tokenizer, do
  Dashboard Z2PAY; sem ela o cartão responde erro claro em PT)

No Booking (secrets das Edge Functions):

- `ZAILOM_PAY_API_URL=https://api-pay.zailom.com`
- `ZAILOM_PAY_API_KEY=<chave zpk_test_... emitida em /panel/integracoes
  para o produto booking, escopos payments:write+payments:read+recipients:write+recipients:read+payouts:write+payouts:read>`
- `ZAILOM_PAY_WEBHOOK_SECRET=<o mesmo valor configurado no Pay>`

## Roteiro sandbox ponta a ponta (sem dinheiro real)

1. Redeploy da stack do Pay (migrações 015/016/017 aplicam no start) e
   conferir `GET /health`.
2. Painel do Pay → Integrações → emitir chave do produto **booking**,
   ambiente **sandbox**, escopos `payments:write` + `payments:read`.
3. Configurar os segredos dos dois lados (acima) e redeploy das Edge
   Functions do Booking que usam o Pay.
4. No Booking, empresa de teste com `client_payment_provider =
   'zailom_pay'`, chave PIX da empresa (e do autônomo, se houver divisão)
   cadastradas; agendar e pagar online (PIX): o checkout mostra o
   copia-e-cola `SANDBOX-PIX-...`.
5. Confirmar o pagamento simulado: abrir o `checkout_url` da cobrança
   (cartão/boleto) e clicar em "Simular pagamento aprovado", ou
   `POST /v1/charges/{id}/simulate {"status":"paid"}` com a chave.
   Esperado: webhook `charge.paid` entregue (200), Booking confirma o
   pagamento e registra o repasse; `GET /api/v1/admin/charges` mostra a
   divisão `paid`.
6. Repetir a criação com a mesma `Idempotency-Key`: mesma cobrança, sem
   duplicar. Tirar a chave PIX da empresa: checkout bloqueia com aviso.
7. Estornar: `POST /v1/charges/{id}/refund` com `Idempotency-Key` do
   cancelamento → `refund.status=refunded`, divisão `reversed`,
   webhook `charge.refunded`, Booking marca estornado. Repetir com a
   mesma chave devolve o mesmo estorno; em `processing`, consultar
   `GET /v1/charges/{id}/refund` até fechar; em `failed`, nova chave.
8. Estorno parcial (retenção): mesma rota com `amount` menor que o
   total (reais) + `Idempotency-Key` estável → `refund.is_partial`,
   cobrança segue `paid`, saldos revertem só a parte proporcional
   (retido continua sacável), webhook `charge.partially_refunded`
   com `total_refunded_amount`/`remaining_amount`. Repetir a mesma
   chave/valor devolve a mesma linha; um segundo parcial até o
   restante fecha a cobrança em `refunded`.

Testes puros: `cd backend && npm test` (divisão, idempotência, HMAC,
bloqueio sem chave PIX, reversão do estorno, travas do sandbox).
