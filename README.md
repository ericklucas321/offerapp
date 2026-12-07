# Offer

Aplicativo local para pesquisar ofertas e enviar aos grupos do WhatsApp. Usa Node.js 24, SQLite e uma interface sem framework.

## Iniciar

Execute `INSTALAR.bat` na primeira instalação. Depois, abra o aplicativo com `ABRIR.bat`: ele inicia o servidor sem janela, abre o navegador e, na primeira vez, cria o atalho **Offer** na área de trabalho. Use `INICIAR.bat` quando quiser ver as mensagens do servidor. O endereço padrão é http://127.0.0.1:3210/. `PORT` e `DATA_DIR` podem ser definidos no `.env`. Use somente uma instância por banco.

## Configurar e usar

1. Em **Configurações → Conexões**, conecte o WhatsApp e a extensão do navegador. A extensão atual é a **0.5.0**: extraia o download, carregue a pasta em `chrome://extensions` ou `edge://extensions` e clique **Conectar extensão** no painel. Depois de atualizar os arquivos, recarregue a extensão.
2. Valide cada loja com um produto real, usando sua conta afiliada conectada no navegador. **Testar agora** faz o mesmo sem link: pesquisa um produto, lê preço, estoque e link afiliado e mostra cada etapa com o tempo gasto.
3. Em **Grupos**, habilite os grupos que podem receber ofertas e defina horários e intervalo. Os horários usam Brasília. Início igual ao fim permite 24 horas.
4. Em **Grupos**, escolha os nichos, as lojas, a faixa de preço, o desconto mínimo e a nota mínima de cada grupo. Em **Temas**, os "Termos extras de busca" ampliam a pesquisa.
5. Clique **Iniciar** na barra superior. **Pausar** interrompe novas buscas, leituras de produto e envios.

Com a operação ativa, o Offer pesquisa os temas a cada 30 minutos, lê cada produto no navegador, gera o link afiliado e envia aos grupos do tema o que cumpre as regras. Não há aprovação manual.

Para incluir um produto específico, use **Adicionar por link** na tela Operação: cole o link e escolha o tema. O produto passa pela mesma leitura e pelas mesmas regras do tema; a lista de links mostra se foi para a fila ou por que não será enviado.

A extensão faz as leituras numa janela minimizada própria, sem tirar o foco do que você está usando. Página que não abre ou produto ilegível falha só aquele produto. Conta deslogada ou verificação suspende a loja; o gerador afiliado só suspende após falhar em 3 produtos seguidos. Uma loja suspensa é testada de novo a cada ciclo de busca com o último produto lido e volta sozinha quando o teste passa.

Instalação nova começa pausada. Ao reiniciar, o aplicativo mantém o estado escolhido. Computador, aplicativo e navegador precisam permanecer ativos.

## Novidades da 6.1.0

- **Banco permanente.** No Windows o banco fica em `%LOCALAPPDATA%\Offer\data`. Na primeira subida o Offer copia o banco antigo de `app\data` sem apagar a origem. O painel mostra o caminho. Se o Offer antigo ainda estiver aberto, a nova versão avisa e não sobe.
- **Mensagem nova.** "De: X | Por: Y 🔥", uma linha de cupom da página ("🎟 Com o cupom da página: R$ Z"; cupom condicional mostra a condição; ou "🎟 Cupom disponível na página") e rodapé só com o link.
- **Filtros por grupo.** Cada grupo escolhe nichos (14), lojas, faixa de preço, desconto mínimo (padrão 20%; oferta sem "De" conta como 0%) e nota mínima. Todo descarte mostra o motivo. Os antigos temas viraram "Termos extras de busca".
- **Fontes de ofertas.** Telegram público e Promobit por nicho. Todas nascem desligadas até você ligar.
- **Histórico de preço.** O Offer guarda o histórico, marca "Menor preço" e tem a aba **Monitor** com preço alvo.
- **Shopee.** O link sai pela API oficial de afiliado, com App ID e Secret em **Configurações**. Sem credenciais, segue o gerador da página.
- **Extensão 0.5.0.** Lê o "De" e o cupom da página no Mercado Livre, na Amazon e na Shopee.

## Regras do envio

- Preço, estoque e link afiliado vêm do navegador e são lidos de novo antes de cada envio.
- Cada grupo escolhe seus nichos, lojas, faixa de preço, desconto mínimo e nota mínima. A oferta só vai para o grupo que ela atende; sem nichos marcados, o grupo aceita todos. Quando o grupo descarta uma oferta, o motivo aparece (fora do nicho, loja, faixa de preço, desconto ou nota).
- Aumento de preço ou mudança de condição cancela o agendamento; a oferta é reavaliada com os dados atuais. Queda de preço com a mesma condição atualiza a mensagem.
- Cada grupo tem horário e intervalo próprios. Não há teto diário de publicações.
- O mesmo produto e variante só podem se repetir no grupo após 72 horas, salvo queda adicional de 10%.
- Resultado incerto exige conferir o grupo antes de tentar novamente. Não há repetição automática desse envio.

Em **Auditoria** aparece cada leitura feita pelo navegador: preço, condição, estoque, link afiliado, a decisão (oferta, descartado, falha), o motivo e a situação atual de envio. **Exportar CSV** baixa tudo para planilha.

Acompanhe a fila e o histórico em **Envios**. Mudanças nas regras do grupo cancelam seus envios agendados, que são reavaliados.

O banco recebe uma cópia diária em `data/backup/` (as 7 mais recentes).

## Verificar e distribuir

Use Node.js 24 ou superior. `RUNTIME.bat` prefere um Node portátil em `runtime/node` (fora do Git) e depois o do sistema:

```text
npm run verify          # extensão, sintaxe, testes e formatação
npm run test:ui         # interface com banco temporário e transporte fictício
npm run build:package   # distribuição sem dados e credenciais
```

Os testes de interface usam uma instalação existente de Playwright e um navegador; veja [test-ui/README.md](test-ui/README.md). Não enviam mensagens reais. A validação das contas e das páginas reais das lojas depende do ambiente do usuário.

Para atualizar, encerre o aplicativo e preserve `data/` e `.env`. Não compartilhe o banco nem a sessão do WhatsApp.

A extensão usa as ferramentas afiliadas visíveis das lojas. Alterações dessas páginas podem exigir ajustes. Não extrai credenciais nem utiliza serviços pagos.

Veja [ARQUITETURA.md](ARQUITETURA.md) para localizar o código. As auditorias anteriores permanecem em `AUDITORIA*.md` e `docs/` como registros históricos.
