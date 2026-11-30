# Arquitetura inicial

## Contextos

- **Core financeiro:** participantes, empresas, produtos de origem, contas contábeis, lançamentos e auditoria.
- **Payments:** intenção de pagamento, tentativa, confirmação, cancelamento, reembolso e chargeback.
- **Allocation:** regras versionadas de comissão, taxas e distribuição entre empresa, profissionais e Zailom.
- **Receivables:** valores a receber, prazos, reservas, bloqueios e disponibilidade.
- **Payouts:** solicitações e ordens de saque, agendamento, execução, falha e conciliação.
- **Anticipation:** simulações e operações de antecipação, sujeitas à elegibilidade e oferta do provedor.
- **Provider integrations:** interface comum e adaptadores independentes (Z2PAY primeiro).
- **Reconciliation:** comparação entre eventos, transações, saldos e repasses do provedor.
- **Product API:** integração autenticada para Booking, Flow, Orbit e outros produtos.

## Stack e infraestrutura

- API: Node.js 22 + Fastify 5.
- Banco: PostgreSQL 16 (postgres:16-alpine), em container Docker próprio.
- Deploy: Docker Compose/Portainer, seguindo o padrão operacional do Orbit.
- Banco, usuário, senha, volume e container exclusivos do Zailom Pay; não compartilhar instância nem credenciais com Orbit.
- Backend acessa PostgreSQL pela rede privada pay_data_net. A porta do banco não é publicada no host.
- Rede externa zailomOrbit_net conecta a API ao Traefik.
- Não utilizar Supabase, Supabase Auth, Edge Functions, RLS ou tipos/funções exclusivos do Supabase.
- Autenticação e autorização serão implementadas no backend; a estratégia de identidade entre produtos será definida antes dos endpoints de produção.

## Endereços e roteamento

- pay.zailom.com: painel web.
- api-pay.zailom.com: API pública.
- Os dois hosts apontam inicialmente para o serviço Fastify. O painel inicial é apenas uma página de apresentação; a aplicação web será adicionada separadamente sem alterar o domínio da API.

## Banco e migrações

- O container PostgreSQL usa volume persistente zailom_pay_postgres_data.
- A API executa migrações SQL versionadas na inicialização, sob advisory lock do PostgreSQL.
- O histórico de migrações é mantido em zp_schema_migrations.
- Segredos são configurados no Portainer como variáveis da stack; nunca devem ser versionados no Git.

## Modelo de integração

Produtos Zailom -> API Zailom Pay -> domínio financeiro/ledger -> adaptador do provedor -> infraestrutura financeira contratada.

Os produtos não devem integrar diretamente com a Z2PAY nem armazenar credenciais dela. O Zailom Pay mantém IDs externos e referências necessárias para rastreabilidade.

## Ledger

O ledger será de partidas dobradas. Cada operação contabilizada gera uma transação com dois ou mais lançamentos, e a soma dos débitos deve ser igual à soma dos créditos na mesma moeda.

Não manter saldo como fonte primária de verdade. Saldos apresentados na API serão derivados dos lançamentos ou de projeções reconstruíveis e verificáveis.

Separar, no mínimo:
- pendente de confirmação;
- recebível futuro;
- liquidado pelo provedor;
- disponível para saque;
- reservado/bloqueado;
- antecipado;
- pago/transferido;
- estornado/reembolsado;
- contestado/chargeback.

## Distribuição

As regras de distribuição devem ser versionadas e congeladas na transação no momento da venda. Alterações futuras não podem modificar vendas anteriores.

Uma distribuição pode conter:
- valor bruto;
- custo do meio de pagamento;
- tarifa Zailom;
- comissão de profissional;
- valor líquido da empresa;
- reservas e ajustes.

O motor calcula a distribuição; o adaptador do provedor executa a operação compatível com o contrato e a API disponíveis. Não presumir que split externo, saldo interno e saque são a mesma operação.

## Segurança e integridade

- Idempotency key obrigatória para comandos financeiros críticos.
- Webhooks verificados, persistidos antes do processamento e processados de forma idempotente.
- Controle de acesso por produto, empresa e participante.
- Trilha de auditoria para ações administrativas.
- Nenhuma credencial de provedor no frontend.
- Nenhum endpoint de saque sem autorização, validação de titularidade e política de risco.
- Valores sempre em centavos e moeda explícita.

## Limites importantes

O ledger do Zailom é registro contábil e operacional. A guarda, liquidação e movimentação efetiva dos recursos dependem da instituição/provedor contratado e do modelo aprovado. A arquitetura não deve pressupor que a Zailom pode custodiar recursos de terceiros em conta própria.

## Decisões técnicas e validações pendentes

- As chaves máquina-a-máquina por produto já estão implementadas; falta integrar o ciclo de identidade/autorização do Booking, Flow e Orbit aos endpoints de domínio.
- A documentação pública da Z2PAY já foi localizada. Faltam configurar credenciais e URL oficiais de sandbox, executar o roteiro ponta a ponta e validar os contratos de cada endpoint/webhook com respostas reais.
- O suporte confirmou que a Zailom pode definir taxas próprias de saque e antecipação; falta confirmar no contrato operacional a forma de cobrança, divulgação e eventuais limites.
- O suporte confirmou que a responsabilidade por chargeback pode ficar na plataforma ou nos recebedores. A política por participante já existe no motor de split; falta fechar o fluxo operacional de recuperação de saldo negativo, reservas e contestação.
- A conciliação de pagamentos, carteiras, saques, antecipações, reembolsos e chargebacks ainda precisa ser implementada e validada com eventos reais.


## Decisões após alinhamento com a Z2PAY

- Uma única conta/integração Z2PAY poderá atender os produtos Zailom sob o mesmo CNPJ; a separação por Booking, Flow, Orbit, empresa e participante permanece no Zailom Pay.
- O cadastro de recebedor e o KYC podem ser incorporados à experiência dos produtos. O recebedor não precisa operar o painel da Z2PAY; o provedor executa a esteira de verificação e devolve estados/link de onboarding.
- Contas bancárias tradicionais podem ser destino de saque quando cadastradas em nome do mesmo titular do recebedor, conforme confirmação do suporte. Os dados bancários completos não devem ser persistidos no Zailom Pay sem necessidade; guardar IDs externos, estado de titularidade e dados mascarados.
- Taxas próprias de saque e antecipação são configuráveis pelo Zailom Pay, separadas das tarifas cobradas pela Z2PAY.
- A responsabilidade por chargeback pode ser definida por participante no split, inclusive com responsabilidade da plataforma ou distribuída. O motor de split armazena essa decisão por regra e por venda.
- Ledger interno continua sendo fonte contábil do Zailom Pay; saldos sacáveis e liquidação devem ser reconciliados com as carteiras e eventos do provedor.

## Controle de ativação e segurança

- Z2PAY permanece desabilitada por padrão (`Z2PAY_ENABLED=false`).
- O transporte do provedor usa `x-api-key` no backend e URL base configurada por ambiente.
- Nenhuma chamada de pagamento, saque ou antecipação é executada apenas por salvar uma regra interna.
- Comandos financeiros devem ser gravados em outbox com chave idempotente; timeout/resultado desconhecido exige reconciliação antes de qualquer reenvio.
- Credenciais de Booking, Flow e Orbit são chaves máquina-a-máquina separadas, com escopos e revogação individual.


## Webhooks Z2PAY

O endpoint `POST /api/v1/webhooks/z2pay` captura o raw body antes do parser JSON, valida `X-Webhook-Signature` com HMAC-SHA256 e `timingSafeEqual`, e persiste o envelope em `zp_provider_events` usando o ID estável de entrega `whd_...` como chave idempotente. A resposta 2xx é enviada após persistência. O worker que transforma eventos em lançamentos contábeis e reconcilia estados ainda é uma etapa separada.
