# Código do Offer

O Offer usa Node.js 24, SQLite e JavaScript sem framework. Não há servidor externo nem etapa de compilação para executar o aplicativo.

O fluxo é: pesquisar por tema ou receber link + tema → ler o produto e obter o link afiliado → aplicar as regras do tema e do grupo → atualizar preço e estoque → enviar → registrar o resultado. Há um único controle de operação (`operation_active`) e a autorização de destino é o grupo habilitado.

## Onde alterar

| Arquivo | Responsabilidade |
| --- | --- |
| `src/app.mjs` | Iniciar e encerrar servidor, pesquisa, fila e WhatsApp. |
| `src/http/server.mjs` | API local, arquivos do painel e validação de acesso. |
| `src/application/platform.mjs` | Coordenar grupos, temas, links e trabalhos do navegador. |
| `src/application/automatic-publication.mjs` | Escolher uma oferta elegível por grupo e agendar o envio. |
| `src/domain/` | Regras de preço, mensagem, horários, repetição e publicação. |
| `src/infrastructure/repository.mjs` | Consultas e gravações no SQLite. |
| `src/infrastructure/whatsapp.mjs` | Sessão e transporte WhatsApp. |
| `src/jobs/queue.mjs` | Executar a fila e conferir as regras antes do envio. |
| `src/shared/` | Parser compartilhado com a extensão e regra de estoque. |
| `public/` | Painel: HTML, CSS e JavaScript. |
| `extension/` | Pareamento com o painel e leitura das páginas das lojas. |

## Persistência e execução

O SQLite guarda ofertas, capturas, temas, grupos, conexões, trabalhos do navegador, aprovações e histórico. As migrações preservam os dados existentes. `Store.transaction()` concentra o commit e o rollback das operações síncronas. Tabelas antigas (capturas, lotes) permanecem para preservar o histórico, sem uso pelo fluxo atual.

Uma trava impede dois processos usando o mesmo banco. O repositório reutiliza consultas preparadas. As listas reaproveitam as ofertas carregadas e os destinos são consultados diretamente nas associações entre ofertas, temas e grupos. A automação consulta a conexão da extensão sem montar o estado inteiro do painel e carrega seus candidatos uma vez por ciclo.

A pesquisa roda a cada 30 minutos, sem ciclos simultâneos. A fila verifica pausa, destinos, horários, intervalo, identidade do produto, preço, estoque e repetição antes de transportar a mensagem. A checagem final também usa as regras atuais do automático. Uma entrega incerta não é reenviada automaticamente.

A migração 4 converteu os três controles antigos (busca, automático e pausa) em `operation_active`, mantendo a condição mais restritiva, desabilitou grupos fora da autorização antiga e cancelou envios pendentes da aprovação manual. A inicialização preserva o estado da operação; instalação nova começa pausada. Pausado, o navegador só recebe testes de conexão. O encerramento aguarda a execução em andamento e a gravação da sessão. Uma cópia diária do banco fica em `data/backup/`.

## Navegador e painel

A extensão MV3 usa pareamento e token local. O servidor valida Host e origem; apenas a extensão registrada acessa as rotas de trabalhos e resultados. As credenciais das lojas permanecem no navegador.

Os adaptadores de Mercado Livre, Amazon e Shopee leem páginas e ferramentas afiliadas visíveis. Falhas de uma oferta não devem suspender toda a loja; bloqueios da conta exigem revalidação.

O painel tem três áreas: Operação (estado, link + tema, links adicionados), Envios e Configurações. Atualiza os dados periodicamente, preservando formulários em edição e seleções. Fila e histórico usam paginação por cursor.

## Verificação

`npm run verify` verifica extensão, sintaxe, testes e formatação. `npm run test:ui` exercita o servidor e a interface com banco temporário, requisições externas bloqueadas e transporte fictício. Os testes não substituem a conferência das integrações reais nas contas do usuário.
