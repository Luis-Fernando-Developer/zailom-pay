# Zailom Pay

Núcleo financeiro do ecossistema Zailom. O objetivo é centralizar regras financeiras, ledger, divisão de valores, recebíveis, saques, conciliação e integrações com provedores de pagamento.

## Direção do produto

- Zailom Pay é a camada de orquestração e gestão financeira dos produtos Zailom.
- Booking é o primeiro produto integrado; a arquitetura deve permitir integrar Flow, Orbit e produtos futuros.
- Z2PAY é o provedor financeiro prioritário em avaliação, mas a aplicação não deve ficar acoplada a um único provedor.
- O ledger interno registra a posição contábil de cada participante; não representa, por si só, custódia ou autorização para movimentar recursos.
- Beneficiários poderão precisar de cadastro, KYC e aprovação no provedor antes de receber repasses.
- Nenhuma transação será considerada liquidada apenas porque foi criada no Zailom Pay: estados financeiros devem ser confirmados por eventos e conciliação do provedor.

## Princípios obrigatórios

1. Ledger imutável e auditável, com lançamentos balanceados.
2. Valores monetários armazenados em unidades mínimas inteiras (centavos), nunca em ponto flutuante.
3. Idempotência em operações e webhooks.
4. Separação entre pagamento, distribuição, recebível, saldo disponível e saque.
5. Toda movimentação deve ter origem, produto, empresa e participante identificáveis.
6. Segredos e credenciais de provedores somente no backend.
7. Adaptadores de provedores isolados do domínio financeiro.
8. Reembolsos, chargebacks e ajustes devem gerar lançamentos compensatórios; nunca editar o histórico.
9. Ambiente de desenvolvimento/testes não deve movimentar dinheiro real.
10. Regras regulatórias, contratuais e de KYC devem ser respeitadas; não presumir que ledger próprio substitui a estrutura regulada do parceiro.

## Banco de dados e infraestrutura

- PostgreSQL 16 em container Docker próprio no VPS, seguindo o padrão utilizado pelo Zailom Orbit.
- Instância, volume, credenciais e ciclo de vida independentes do Orbit: Zailom Pay terá seu próprio banco e usuário de banco.
- Não utilizar Supabase, Supabase Auth, Edge Functions ou recursos específicos do Supabase.
- Backend Fastify em Node.js 22, conectado ao PostgreSQL por rede privada Docker.
- O PostgreSQL não publica porta no host; apenas a API acessa o banco pela rede interna.
- A rede externa zailom_pay_net é usada para comunicação com o Traefik. A rede pay_data_net mantém o banco isolado.
- O Compose cria volume persistente exclusivo zailom_pay_postgres_data.

## Endereços

- Painel: https://pay.zailom.com
- API: https://api-pay.zailom.com

## Deploy inicial

1. Configure no DNS os dois hosts acima apontando para o proxy/servidor já utilizado pela Zailom.
2. No Portainer, crie a stack a partir deste repositório.
3. Defina POSTGRES_PASSWORD como uma senha longa, aleatória e exclusiva da instância Pay.
4. Confirme que a rede Docker externa zailom_pay_net existe e está conectada ao Traefik.
5. Configure ADMIN_EMAIL, ADMIN_PASSWORD (mínimo de 14 caracteres) e ADMIN_NAME nas variáveis da stack. Use uma senha exclusiva e guarde-a em local seguro.
6. Faça o deploy. A API aplica a migração SQL versionada no primeiro start e expõe /health para healthcheck.
7. Não publique a porta 5432 do PostgreSQL.

O arquivo .env.example documenta as variáveis. Em Portainer, cadastre os valores como variáveis da stack; não envie o arquivo real de segredos ao Git.

## Estado atual

- [x] Base de deploy Docker/Portainer.
- [x] PostgreSQL 16 isolado, com volume persistente.
- [x] API Fastify inicial e healthcheck com verificação do banco.
- [x] Aplicação automática da migração financeira inicial.
- [x] Rotas iniciais /, /health e /api/v1/status.
- [x] Autenticação administrativa inicial com sessão HttpOnly e bootstrap do superadmin.
- [ ] Autorização granular e isolamento multi-tenant.
- [x] Painel administrativo em /panel com indicadores reais do PostgreSQL.
- [x] API administrativa protegida por sessão para visão geral.
- [x] API inicial do ledger: contas contábeis, consulta de lançamentos e postagem balanceada.
- [x] Idempotência de lançamentos e bloqueio de alteração/exclusão do histórico contabilizado.
- [x] Plano de contas compartilhado inicial em BRL.
- [x] API administrativa de empresas, participantes e vínculos de beneficiários por provedor.
- [x] Base do motor de distribuição versionado (rascunho, ativação e simulação; schema de snapshot preparado).
- [ ] Serviços de pagamentos, recebíveis e saques reais.
- [x] Transporte seguro Z2PAY com API key no backend e ambiente configurável (sem endpoints financeiros ativados até validar contratos).
- [x] Gestão de credenciais máquina-a-máquina isoladas por produto (Booking, Flow e Orbit).
- [x] Adaptador Z2PAY para cadastro automático de recebedores, geração de link KYC, consulta de status e retentativas idempotentes no Sandbox.
- [x] Cobranças Pix/boleto com split, saldo/saque por recebedor e processamento automatizado de webhooks Z2PAY (homologar no Sandbox antes de produção — `docs/z2pay-homologacao.md`). Cartão aguarda token do Tokenizer no contrato; antecipações fora do escopo.
- [x] Contrato de cobranças do Booking (`POST/GET /v1/charges`, divisão com repasse na chave PIX, estorno com reversão, webhook assinado com outbox) em modo sandbox determinístico; gateway real Z2PAY ligado atrás de `ZAILOM_PAY_CHARGE_PROVIDER=z2pay` — ver `docs/booking-contrato.md` e `docs/z2pay-homologacao.md`.
- [ ] Integração com Flow e Orbit usando chaves próprias por produto.

O painel já consulta indicadores reais do banco. A API do ledger permite registrar lançamentos contábeis internos balanceados, com idempotência e histórico imutável. Isso não inicia pagamentos, não cria saldo sacável e não movimenta dinheiro. A integração com provedores, liquidação, distribuição e saques permanece desativada até que os fluxos contratuais e técnicos sejam definidos.


## API administrativa inicial

Todas as rotas abaixo exigem sessão autenticada. Escritas no ledger exigem perfil `superadmin` ou `admin`.

- `GET /api/v1/admin/overview` — indicadores operacionais.
- `GET /api/v1/admin/ledger/accounts` — plano de contas.
- `POST /api/v1/admin/ledger/accounts` — cria conta contábil.
- `GET /api/v1/admin/organizations` — lista empresas; aceita filtros `q` e `status`.
- `POST /api/v1/admin/organizations` — cadastra empresa.
- `PATCH /api/v1/admin/organizations/:id` — atualiza dados e status da empresa.
- `GET /api/v1/admin/participants` — lista participantes; aceita `q`, `organizationId`, `status` e `kycStatus`.
- `POST /api/v1/admin/participants` — cadastra participante vinculado opcionalmente a uma empresa.
- `PATCH /api/v1/admin/participants/:id` — atualiza dados/status. KYC não é editável (`kycStatus` → `400 kyc_status_readonly`); dado de recebedor enviado/aprovado só muda com `supportReason` auditado.
- `GET /api/v1/admin/provider-recipients` — lista vínculos de beneficiários nos provedores.
- `PUT /api/v1/admin/participants/:id/provider-recipient` — correção de suporte do ID externo (com `supportReason`, auditada, volta pendente). Status de KYC/onboarding, link KYC e titularidade não são editáveis à mão.
- `GET /api/v1/admin/ledger/transactions` — consulta lançamentos contabilizados.
- `POST /api/v1/admin/ledger/transactions` — registra uma transação contábil balanceada.

O endpoint de transações exige `productCode`, `eventType`, `idempotencyKey` e pelo menos dois lançamentos. Cada lançamento informa `accountId`, `direction` (`debit` ou `credit`), `amountMinor` (centavos inteiros) e `currency`. Débitos e créditos devem fechar por moeda. Reutilizar uma chave de idempotência com conteúdo diferente retorna conflito HTTP 409.

O plano de contas inicial cria contas compartilhadas em BRL para valores a liquidar pelo provedor, valores devidos aos participantes, receita de tarifas, despesas de tarifas e reembolsos a pagar. Essas contas são apenas estrutura contábil; não representam dinheiro custodiado ou disponível.


## Empresas, participantes e beneficiários

A API administrativa permite cadastrar empresas e participantes sem depender do provedor financeiro. O CPF/CNPJ é armazenado apenas com dígitos e o sistema exige 11 ou 14 dígitos; a validação de dígitos verificadores e a verificação documental/KYC ainda dependem do fluxo de compliance que será integrado.

O vínculo com o provedor é separado do cadastro do participante. Cada participante tem um registro em `zp_provider_recipients`. **KYC aprovado só com prova da Z2PAY** (webhook assinado ou sync provando `status:"active"`, análise encerrada e sem pendência bloqueante, com fonte/data/ambiente registrados): aprovação manual, de painel, de provedor genérico ou simulada em sandbox nunca aprova recebedor real, e prova de sandbox não vale em produção. O link KYC é gerado automaticamente ao criar/atualizar o recebedor e devolvido na resposta (efêmero, nunca persistido). Depois do envio/aprovação os dados do recebedor travam; alteração só via suporte/admin com `supportReason`, auditada em `zp_recipient_audit_events`, invalidando a prova até novo sync. Mesmo CPF/CNPJ em papéis diferentes (empresa/sócio/autônomo) reaproveita o mesmo recebedor/KYC no mesmo ambiente, com participante e saldo separados.

Todas as alterações administrativas são registradas em `zp_auth_audit`. Os endpoints de escrita exigem perfil `superadmin` ou `admin`. A interface visual de gestão dessas entidades será construída sobre essas rotas.


## Integração Z2PAY e produtos

A documentação pública da Z2PAY descreve recebedores, KYC hospedado, splits, carteiras, recebíveis, saques, antecipações e webhooks assinados. O Zailom Pay mantém a camada de domínio e usa a Z2PAY como infraestrutura de execução.

Configuração no Portainer (segredos somente no ambiente do container):

- `Z2PAY_ENABLED=false` — permanece desabilitado por padrão.
- `Z2PAY_ENVIRONMENT=sandbox`.
- `Z2PAY_API_BASE_URL` — URL base copiada da documentação/conta Z2PAY para o ambiente selecionado.
- `Z2PAY_API_KEY` — API key da Z2PAY, nunca enviada ao frontend.
- Autenticação confirmada no Sandbox da conta: `x-api-key: <Z2PAY_API_KEY>`. Teste somente leitura em `/transactions?page=1&limit=1`: `x-api-key` retornou HTTP 200 e `Authorization: Bearer` retornou HTTP 401.
- `Z2PAY_WEBHOOK_SECRET` — segredo de assinatura dos webhooks.

O painel `/panel/integracoes` emite credenciais internas independentes para Booking, Flow e Orbit. Cada chave tem ambiente, permissões e revogação própria. O segredo completo é exibido somente uma vez.

O painel `/panel/distribuicao` permite criar regras versionadas por produto/operação e, opcionalmente, por empresa; configurar quem absorve a taxa da plataforma e a responsabilidade de chargeback por participante; definir participante residual; simular a distribuição em centavos; e ativar somente quando todos os recebedores estiverem vinculados e aprovados no cadastro Z2PAY.

Rotas administrativas:
- `GET /api/v1/admin/integrations/status`
- `POST /api/v1/admin/integrations/z2pay/connection-check` — testa autenticação no sandbox por meio de uma consulta somente leitura a `/transactions`; não cria cobrança.
- `GET /api/v1/admin/integrations/product-keys`
- `POST /api/v1/admin/integrations/product-keys`
- `DELETE /api/v1/admin/integrations/product-keys/:id`
- `GET /api/v1/admin/allocation-rules`
- `POST /api/v1/admin/allocation-rules`
- `POST /api/v1/admin/allocation-rules/:ruleId/activate`
- `POST /api/v1/admin/allocation-rules/:ruleId/simulate`

Credenciais internas de produto usam `Authorization: Bearer zpk_test_...` ou `zpk_live_...`. A API retorna produto, ambiente e escopos em `GET /api/v1/integrations/me`. Somente o hash da chave é persistido.


### Onboarding automático de recebedores por produto

O cadastro de empresas é iniciado pelo produto (Booking, Flow ou Orbit), nunca pelo empresário no painel administrativo do Pay. Cada produto usa sua própria API key máquina-a-máquina com os escopos `recipients:write` e `recipients:read`.

Rotas de integração:
- `POST /api/v1/recipients` — cria/vincula a empresa e o participante no Pay usando `externalOrganizationId` estável do produto; solicita a criação mínima do recebedor na Z2PAY.
- `GET /api/v1/recipients/:participantId` — consulta o vínculo, status de cadastro e KYC.
- `POST /api/v1/recipients/:participantId/kyc-link` — novo link individual de KYC quando necessário. Normalmente não é preciso chamar: criar/atualizar e sincronizar já devolvem `kycUrl` automaticamente. A URL é efêmera e não é armazenada no Pay.
- `POST /api/v1/recipients/:participantId/sync` — solicita sincronização imediata do status na Z2PAY.

O cadastro mínimo enviado à Z2PAY contém somente nome, e-mail, documento e tipo. Dados bancários/endereço não são enviados parcialmente; o empresário conclui as informações exigidas no formulário hospedado de KYC. O mesmo documento pode ser reaproveitado pelo provedor quando já estiver cadastrado em outra conta, conforme contrato da Z2PAY.

Falhas temporárias não bloqueiam o cadastro no produto: a operação fica registrada no diário idempotente e o worker tenta novamente com a mesma chave. Outro worker consulta periodicamente recebedores pendentes/em análise e sincroniza os estados conhecidos para o participante. O Pay não cria usuário, senha ou acesso de painel para o empresário.

A ativação de regras de distribuição continua bloqueada até todos os recebedores da regra estarem vinculados e aprovados. O ambiente desta etapa permanece restrito ao Sandbox.

### Webhook Z2PAY

- Endpoint público: `POST https://api-pay.zailom.com/api/v1/webhooks/z2pay`.
- Cadastre o webhook na Z2PAY com o mesmo segredo configurado em `Z2PAY_WEBHOOK_SECRET`.
- A assinatura `X-Webhook-Signature` é validada por HMAC-SHA256 sobre o corpo bruto, usando comparação em tempo constante.
- O ID de entrega `whd_...` é a chave de deduplicação. Eventos repetidos recebem `200` sem duplicar a inbox.
- Eventos válidos são persistidos em `zp_provider_events` antes de responder. O processamento contábil/financeiro dos eventos ainda será implementado; a inbox não deve ser confundida com conciliação concluída.
- A URL base padrão de sandbox é `https://api.sandbox.z2pay.com/v1`. Produção deve usar a URL oficial fornecida para a conta.


## Novos módulos operacionais

- Estorno contábil: `POST /api/v1/admin/ledger/transactions/:id/reverse`. Cria uma transação compensatória e preserva os lançamentos originais.
- Pagamentos normalizados: `POST /api/v1/payments` e `GET /api/v1/payments/:id`, autenticados por chave de produto com escopos `payments:write` e `payments:read`. A criação interna não envia cobrança ao provedor.
- Consulta administrativa: `GET /api/v1/admin/payments`.
- Conciliação manual e auditável de eventos recebidos: `POST /api/v1/admin/integrations/z2pay/events/:eventId/reconcile`. Os campos normalizados devem ser confirmados contra a documentação oficial antes de automatizar o mapeamento.
- Central financeira: `/panel/finance`.
- Simulador: `POST /api/v1/admin/simulator/payments` e `POST /api/v1/admin/simulator/payments/:id/transition`. Exige `ZAILOM_SIMULATOR_ENABLED=true`; por padrão permanece desativado. Registros simulados não chamam provedores nem criam lançamentos no ledger.

As migrações `010_ledger_reversals` e `011_payment_lifecycle` são aplicadas automaticamente. A Z2PAY permanece desabilitada por padrão; não habilite movimentação real até concluir homologação, conciliação e validação contratual.

## Cobranças do Booking (contrato /v1/charges)

`POST /v1/charges` e `GET /v1/charges/:id` implementam o contrato com o
Booking: idempotência por `Idempotency-Key`, divisão empresa/autônomo/taxa
somando o total, bloqueio sem chave PIX de recebimento, estorno com
reversão da divisão e webhook assinado (`x-zailom-pay-signature`) com
outbox e retentativas. Padrão **sandbox determinístico**
(`ZAILOM_PAY_CHARGE_PROVIDER=sandbox`, só chave `zpk_test_...`, sem
dinheiro real); com `z2pay`, a cobrança vai para a Z2PAY com split entre
recebedores KYC aprovados, saldo/saque por recebedor e webhook de
entrada mapeado. Segredos dos dois lados em `docs/booking-contrato.md`;
homologação sandbox em `docs/z2pay-homologacao.md`.
Testes puros: `cd backend && npm test`.
