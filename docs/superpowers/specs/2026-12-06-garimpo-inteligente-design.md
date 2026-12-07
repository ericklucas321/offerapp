# Garimpo inteligente: fontes, nichos, leitura, nota e mensagem

Data: 06/12/2026 · Base: offerapp `main` (2eb1111, versão 6.0.0, extensão 0.4.3)

## Por que

Quem está no grupo clica e compra quando percebe na hora que o preço é atrativo: desconto
real, de preferência com cupom. Hoje o Offer não entrega isso:

- **Busca burra.** Cada palavra de cada tema vira uma busca na loja, e o Offer pega os
  primeiros ~20 links da página de resultados, sem olhar desconto. O tema prende a busca às
  palavras que o usuário escreveu.
- **Leitura fraca.** A extensão erra ou não acha preço, preço antigo, estoque e condição de
  pagamento. No Mercado Livre o preço antigo sai sempre vazio, então o "De" nunca aparece. Cupom
  da página nunca é lido. Amazon e Shopee usam seletores genéricos.
- **Mensagem de ficha técnica.** Título cru do vendedor, sem "De/Por", linha solta de variante e
  um aviso de rodapé. O concorrente (@OREIDAPROMOBR) mostra em 2 segundos o que é e quanto se
  economiza.

O objetivo do usuário é **automatizar a operação**: o Offer roda sozinho e publica só oferta boa.

## Referência

O modelo é o **pega-oferta** (`github.com/matheusmongarde/pega-oferta`, MIT). O usuário prefere o
jeito dele: achar ofertas em fontes que já fazem curadoria, classificar por nicho, dar nota e
descartar com motivo. Reescrever no estilo do Offer (Node, `node:sqlite`, `public/app.js`), sem
trazer a pilha dele (Next.js).

A diferença que fica: o Offer já abre a página do produto com a extensão para gerar o link de
afiliado. Nessa mesma leitura ele confere preço, preço antigo, cupom e estoque. Não é leitura a
mais.

## Metas

0. **Banco permanente (pedido do usuário, condição para o item 6).** Hoje o banco fica em
   `app\data`, dentro da pasta de cada instalação (`DATA_DIR=./data`). Instalação nova em outra
   pasta começa vazia, e o usuário vê isso como "o banco apagou" (achado: um banco antigo com 197
   ofertas e 5.646 preços ficou em `Documents\Codex\...\offerapp\data`). O código não apaga nada.
   Correção: no Windows, sem `DATA_DIR` explícito, o banco passa a morar numa pasta fixa do usuário
   (`%LOCALAPPDATA%\Offer\data`), fora da pasta do programa. Na primeira subida, se a pasta fixa
   estiver vazia e `app\data` tiver banco, o Offer copia o banco (e `wa-auth`) para lá sem apagar a
   origem. O painel mostra onde o banco está.
1. **Fontes de ofertas** (`src/lib/coletor.ts`, `src/lib/telegram-publico.ts`): canais públicos do
   Telegram pela prévia `t.me/s/<canal>` e sites de promoção por nicho (o pega-oferta usa
   Promobit). Entram ao lado da busca atual na loja. Cada fonte vem desligada; o usuário liga.
2. **Nichos no lugar dos temas** (`src/lib/nichos.ts`): catálogo de 14 nichos com palavras para
   classificar ofertas pelo título, mais o nicho da fonte de onde a oferta veio. O grupo escolhe
   nichos, não palavras.
3. **Nota e descarte** (`src/lib/nota-oferta.ts`, `motivoDescarte` em `src/lib/grupos.ts`): nota de
   0 a 100 com as partes visíveis (desconto, preço antigo confirmado, cupom, foto, loja, título).
   Cada grupo tem desconto mínimo, nota mínima, faixa de preço e lojas. Todo descarte mostra o
   motivo.
4. **Leitura melhor da página** nas três lojas: preço, preço antigo, cupom, estoque e condição de
   pagamento.
5. **Mensagem nova** no formato aprovado.
6. **Histórico e monitor de preço** (`historico_precos` em `src/lib/db-v3.ts`, `checarMonitor` em
   `src/lib/automacao.ts`).
7. **Link de afiliado da Shopee pela API oficial** (`src/lib/shopee-api.ts`).

## Fora do escopo

- IA (provedores, custos, teto diário) e painel novo de travas: projeto à parte. As travas atuais
  do Offer (janela, intervalo, repetição, limite) continuam como estão.
- Teto extra de leituras por hora: vale o ritmo atual da extensão (um job por vez, janela
  minimizada).
- Escolher "foto de uso": usa a foto principal do anúncio.
- Postar em outras redes, vitrine/link na bio, rastreamento de cliques, CRM, voz.
- Abertura/gancho na mensagem e linha de variante: o usuário recusou.

## O que tornaria isto um fracasso, mesmo funcionando

- Publicar preço, estoque ou cupom diferente do que a página da loja mostra.
- "De" inventado.
- Link sem a tag de afiliado do usuário.
- Fontes de terceiros ligadas sem o usuário escolher.

## Decidido com o usuário

### Lojas

Mercado Livre, Amazon e Shopee entram. O Mercado Livre vai primeiro em cada entrega; Amazon e
Shopee vêm na mesma entrega ou na seguinte.

### Mensagem

```
Kit 6 Pratos Rasos de Vidro 26cm Nadir

De: R$ 119 | Por: R$ 73,90 no Pix 🔥
🎟 Com o cupom da página: R$ 66,51

🛒 https://meli.la/1HJFSrP
```

- **Nome:** curto e limpo, encurtado por regra a partir do título do anúncio (sem "…" cortado).
- **Preço:** "De: X | Por: Y <condição> 🔥". O "De" só aparece quando a página mostra preço
  riscado maior que o atual. Sem isso, a linha é só "Por: Y <condição>".
- **Cupom:** linha do preço com cupom só quando a página mostra o cupom e o cálculo é possível.
  Sem cálculo possível: "🎟 Cupom disponível na página".
- **Imagem:** foto principal do anúncio.
- **Rodapé:** só o link. Sai o aviso "Link afiliado • preço e estoque sujeitos a alteração".
- **Sem** abertura/gancho e **sem** linha de variante.

### Cupom condicional

Cupom com condição (primeira compra, Méli+, cartão Mercado Pago) é publicado com a condição
escrita, nunca descartado só por ser condicional:

```
🎟 Com cupom de primeira compra: R$ 66,51
```

O "Por" continua sendo o preço sem condição de elegibilidade (`snapshotFromDocument` já recusa
preço condicionado como preço geral). A extensão não clica em "ativar/aplicar cupom"; só lê o que
a página mostra. Código de cupom vindo de fonte só aparece na mensagem se a página da loja mostrar
o mesmo cupom.

### Leitura da página

A extensão lê primeiro os dados estruturados da página (no Mercado Livre, o estado em JSON
embutido; na Amazon e na Shopee, o que cada loja oferecer, como `ld+json`), numa ida só. Os
seletores ficam como plano B, específicos de cada loja no lugar dos genéricos de hoje. Ao estourar
o tempo, devolve o que já leu. Tudo continua passando pela conferência de identidade atual
(`snapshotFromDocument`).

### Histórico e monitor de preço

Como no pega-oferta: cada leitura de produto grava o preço no histórico. Com 2 ou mais registros, a
oferta no menor preço visto ganha a marca de "menor preço" (pode entrar na nota). O usuário pode
monitorar um produto com preço alvo; quando a leitura mostra preço igual ou abaixo do alvo, vira
oferta e entra na esteira dos grupos. A checagem do monitor usa a leitura da extensão, no mesmo
ritmo das outras.

### Link da Shopee

Como no pega-oferta: com App ID e Secret da Open API de afiliados
(`affiliate.shopee.com.br` → Open API) salvos no painel, o Offer gera o link curto
(`generateShortLink`, `s.shopee.com.br`) pela API, sem clicar no gerador da página. Sem
credenciais, continua o jeito atual. O segredo fica guardado como as outras credenciais do Offer.

### Temas viram nicho do grupo

Cada grupo escolhe nichos do catálogo. As palavras de tema que existem hoje viram **termos extras
de busca** (opcionais) daquele grupo e deixam de ser filtro de envio (`titleMatchesTopic` sai).
Instalações existentes migram cada tema para os grupos dele: palavras viram termos extras, faixa de
preço e lojas passam para o grupo. Nenhum dado é apagado.

## Deixado para quem construir

- Quais fontes entram primeiro e como ler cada uma.
- Pesos exatos da nota e os valores padrão de desconto mínimo e nota mínima (o pega-oferta usa
  desconto até 50 pontos e 10 para cada outra parte; desconto mínimo padrão 20%).
- Formato dos dados estruturados de cada loja e o mapeamento para os campos.
- Regra do nome curto.
- Ordem das entregas, desde que cada uma deixe o Offer funcionando. Sugestão: (1) leitura da página
  e mensagem nova; (2) nichos, nota e descarte com motivo; (3) fontes de ofertas; (4) histórico,
  monitor e API da Shopee.
- Link do Mercado Livre montado direto pela tag (`matt_word` + `matt_tool`, como o pega-oferta faz)
  só depois de confirmar no painel de afiliado que a comissão é creditada; até lá, o gerador da
  página continua.
