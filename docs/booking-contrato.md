# Zailom Pay × Zailom Booking — contrato implementado

Lado do Pay do contrato descrito no Booking em `docs/zailom-pay-contrato.md`
(decisão de Luis em 2026-12-16: pagamentos dos clientes pelo Zailom Pay,
repasse direto na chave PIX de empresa/autônomo, assinatura das empresas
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
- `POST /v1/charges/{id}/refund` — estorno: devolve pelo provedor,
  reverte todas as linhas da divisão e avisa o Booking
  (`charge.refunded`). Repetir é idempotente.
- `GET /api/v1/admin/charges` — visão do painel (sessão admin): cobrança,
  divisão por beneficiário e status de cada repasse.

A divisão é congelada na criação em `zp_charge_split_entries`
(uma linha por beneficiário com parte > 0: `pending → paid → reversed`).
Migração `015_booking_charges` (tabelas `zp_charges`,
`zp_charge_split_entries`, `zp_charge_status_events`,
`zp_webhook_deliveries`), aplicada automaticamente na inicialização da
API, como as demais — basta o redeploy da stack.

## Webhook para o Booking

Destino: env `BOOKING_WEBHOOK_URL`
(`{SUPABASE_URL}/functions/v1/zailom-pay-webhook`). Assinatura:
`x-zailom-pay-signature: sha256=<HMAC-SHA256 do corpo cru>` com
`ZAILOM_PAY_WEBHOOK_SECRET` — **o mesmo valor** do secret homônimo no
Booking. Corpo: `{id (único, evt_...), type, charge {id,
external_reference, status, amount, paid_at}}`, tipos `charge.paid`,
`charge.refunded`, `charge.cancelled`, `charge.failed`.
A entrega é gravada em outbox (`zp_webhook_deliveries`) na mesma
transação da mudança de status; `200` = recebido, outro código/erro de
rede = retry com backoff (worker a cada 30s, até 12 tentativas).
Reenvio do mesmo `id` é seguro: o Booking deduplica.

## Provedor: sandbox hoje, gateway real depois

Env `ZAILOM_PAY_CHARGE_PROVIDER`:

- `sandbox` (padrão): determinístico, **sem dinheiro real**. PIX devolve
  `pix_payload` fictício marcado `SANDBOX-PIX-...`; cartão/boleto devolvem
  `checkout_url` para a página sandbox do próprio Pay
  (`GET /v1/charges/{id}/checkout?token=...`, botão "Simular pagamento
  aprovado"). Também dá para simular por API:
  `POST /v1/charges/{id}/simulate {"status":"paid"|"refunded"|"cancelled"|"failed"}`
  (chave de produto). No pagamento simulado os repasses da divisão viram
  `paid` (simulado) e o webhook assinado é disparado de verdade.
  **Trava**: sandbox só aceita chave de ambiente sandbox (`zpk_test_...`);
  chave live (`zpk_live_...`) recebe `503 charge_provider_not_ready` —
  pagamento fictício nunca é confirmado em produção.
- `z2pay`: gateway real, **ainda não ligado**. Hoje recusa com
  `503 charge_provider_not_ready` e nenhuma cobrança é criada.

### Ligação do gateway real (ponto exato)

Arquivo `backend/src/providers/charge-provider.js`, função
`z2payProvider()`: implementar `createCharge`/`refundCharge` com
`z2payRequest()` de `backend/src/providers/z2pay.js` (auth `x-api-key`
já confirmada no Sandbox; `idempotencyKey = external_reference`),
mapeando a resposta para `{providerChargeId, checkoutUrl, pixPayload,
pixQrCode, bankSlipUrl}`. Antes de liberar (`assertUsable`), homologar
no Sandbox da conta Z2PAY, com o contrato oficial em mãos — **não
adivinhar endpoint/payload**:

1. Criação de cobrança PIX/cartão/boleto com split entre recebedores
   (empresa/autônomo já têm onboarding/KYC via `product-recipients.js`)
   ou, se o modelo for repasse direto na chave PIX, a operação de
   transferência PIX correspondente — confirmar qual dos dois o contrato
   da Z2PAY permite para recebedor sem conta no gateway.
2. Webhook do provedor (`POST /api/v1/webhooks/z2pay`, já com assinatura
   e inbox): mapear evento → transição de `zp_charges` + confirmação dos
   repasses (`zp_charge_split_entries` só vira `paid` com confirmação do
   provedor) + webhook de saída para o Booking.
3. Estorno/chargeback no provedor e reversão da divisão.
4. Só então `ZAILOM_PAY_CHARGE_PROVIDER=z2pay` + `Z2PAY_ENABLED=true`
   (sandbox primeiro; produção depois da homologação).

## Segredos a criar (só nomes; nenhum valor no Git)

No Pay (variáveis da stack no Portainer):

- `ZAILOM_PAY_CHARGE_PROVIDER=sandbox` (depois `z2pay`)
- `BOOKING_WEBHOOK_URL=https://<projeto>.supabase.co/functions/v1/zailom-pay-webhook`
- `ZAILOM_PAY_WEBHOOK_SECRET=<segredo forte gerado uma vez>`
- (já existentes) `Z2PAY_ENABLED`, `Z2PAY_ENVIRONMENT`,
  `Z2PAY_API_BASE_URL`, `Z2PAY_API_KEY`, `Z2PAY_WEBHOOK_SECRET`

No Booking (secrets das Edge Functions):

- `ZAILOM_PAY_API_URL=https://api-pay.zailom.com`
- `ZAILOM_PAY_API_KEY=<chave zpk_test_... emitida em /panel/integracoes
  para o produto booking, escopos payments:write+payments:read>`
- `ZAILOM_PAY_WEBHOOK_SECRET=<o mesmo valor configurado no Pay>`

## Roteiro sandbox ponta a ponta (sem dinheiro real)

1. Redeploy da stack do Pay (migração 015 aplica sozinha no start) e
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
7. Estornar: `POST /v1/charges/{id}/refund` → divisão `reversed`,
   webhook `charge.refunded`, Booking marca estornado.

Testes puros: `cd backend && npm test` (divisão, idempotência, HMAC,
bloqueio sem chave PIX, reversão do estorno, travas do sandbox).
