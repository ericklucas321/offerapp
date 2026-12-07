# Garimpo inteligente — plano de implementação

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** banco permanente, leitura de "De" e cupom nas três lojas, mensagem nova, nichos com nota e
descarte por grupo, fontes de ofertas, histórico/monitor de preço e link Shopee pela API.

**Architecture:** o Offer continua o motor (Node 24, `node:sqlite`, `public/app.js`, extensão MV3).
Toda oferta continua nascendo de uma leitura da extensão (`browser_jobs` kind `product`). Fontes de
terceiros e monitores só criam jobs `product`; a decisão de envio sai do tema e passa para filtros
do grupo (`groupDiscardReason`). Os temas existentes ficam como "termos extras de busca".

**Tech Stack:** Node 24 (`node:test`, `node:sqlite`, `fetch`), extensão MV3, Go (launcher), Prettier.

**Spec:** `docs/superpowers/specs/2026-12-06-garimpo-inteligente-design.md`

## Global Constraints

- Nada publicado com preço, estoque ou cupom diferente do que a página da loja mostrou.
- "De" só quando a página mostra preço riscado maior que o atual. Nunca da fonte, nunca do histórico.
- Link sempre com a tag do usuário: gerador da página, ou API oficial da Shopee quando configurada.
- Fontes de terceiros nascem desligadas (`enabled=0`).
- Nenhuma migração apaga dados. Toda migração nova entra no fim de `MIGRATIONS` em
  `src/infrastructure/platform-schema.mjs` (versões 8, 9, 10…).
- A extensão não clica em "ativar/aplicar cupom".
- Mensagem: sem abertura/gancho, sem linha de variante, rodapé só com o link.
- `npm run verify` verde ao fim de cada task (gera `extension/capture.js`, check, testes, prettier).
- Textos para o usuário em português; código e identificadores em inglês, como o resto do projeto.
- Código copiado da lógica do pega-oferta (MIT) leva comentário de origem:
  `// Baseado em pega-oferta (MIT): src/lib/<arquivo>.ts`.

## Review Focus

1. Instalação que já tem `app\data\offers.sqlite` e `.env` com `DATA_DIR=./data`: ao atualizar, o
   banco atual tem que aparecer na pasta fixa, com WhatsApp conectado, sem QR novo. → Task 1.
2. Página com preço riscado **menor** ou igual ao preço atual, ou riscado de parcela: não vira "De".
   → Tasks 2 e 3.
3. Grupo migrado de tema com `max_cents NULL` e várias lojas: depois da migração ele continua
   recebendo as mesmas ofertas que recebia (exceto as abaixo do desconto mínimo). → Task 7.
4. Link de fonte que é afiliado de outra pessoa (`meli.la`, `amzn.to`, `s.shopee.com.br`): vira job
   do produto real ou é ignorado; nunca é publicado com a tag de outra pessoa. → Task 9.
5. Shopee API fora do ar ou credencial errada: o job cai para o gerador da página na próxima leitura
   e o erro aparece em português no painel. → Task 12.

---

## Entrega 0 — banco permanente

### Task 1: Pasta fixa de dados

**Files:**
- Create: `src/infrastructure/data-dir.mjs`
- Modify: `src/app.mjs:17-20`, `.env.example`, `src/http/server.mjs` (rota `/api/health`), `public/app.js` (mostrar o caminho em Configurações)
- Test: `test/data-dir.test.mjs`

**Interfaces:**
- Produces: `resolveDataDir({ root, env, platform, localAppData }) -> string`;
  `adoptLegacyData({ from, to }) -> { adopted: boolean }`.

- [ ] **Step 1: Write the failing tests** em `test/data-dir.test.mjs`:
  - `resolveDataDir` com `platform:'win32'`, `env:{}`, `localAppData:'C:\\U\\L'` → `C:\U\L\Offer\data`.
  - Mesmo caso com `env:{DATA_DIR:'./data'}` (relativo) → também `C:\U\L\Offer\data`.
  - `env:{DATA_DIR:'D:\\x'}` (absoluto) → `D:\x`.
  - `platform:'linux'`, `env:{}` → `path.resolve(root,'data')`.
  - `adoptLegacyData`: `from` com `offers.sqlite`, `offers.sqlite-wal` e `wa-auth/creds.json`,
    `to` inexistente → arquivos copiados, `from` intacto, `{adopted:true}`.
  - `to` já com `offers.sqlite` → nada copiado, `{adopted:false}`.
  - `from` sem `offers.sqlite` → `{adopted:false}`.
- [ ] **Step 2:** `node --test test/data-dir.test.mjs` → FAIL (módulo não existe).
- [ ] **Step 3: Implement** os dois em `src/infrastructure/data-dir.mjs`. Cópia com
  `fs.cpSync(from, to, { recursive:true, errorOnExist:false, force:false })`, depois de checar que
  `to/offers.sqlite` não existe; pule `.offer-runtime*.lock`.
- [ ] **Step 4:** em `src/app.mjs`, `dataDir = resolveDataDir({ root, env: process.env, platform: process.platform, localAppData: process.env.LOCALAPPDATA })`;
  antes de `acquireRuntimeLock`, chame `adoptLegacyData({ from: path.resolve(root,'data'), to: dataDir })`
  quando os dois forem diferentes e logue `Banco copiado de <from> para <to>`.
  Remova `DATA_DIR=./data` de `.env.example`.
  `/api/health` devolve também `dataDir`; Configurações mostra "Banco de dados: <caminho>".
- [ ] **Step 5:** `npm run verify` → PASS.
- [ ] **Step 6: Commit** `feat: banco de dados numa pasta fixa do usuário`.

---

## Entrega 1 — leitura da página e mensagem nova

### Task 2: Mercado Livre lê "De" e cupom da página

**Files:**
- Modify: `src/shared/market-parser.mjs` (`extractMarketDocument`, `snapshotFromDocument`)
- Create: `src/domain/page-coupon.mjs`
- Create: `test/fixtures/ml-product-*.json` (documentos extraídos de páginas reais)
- Test: `test/payment.test.mjs`, `test/page-coupon.test.mjs`

**Interfaces:**
- Produces (snapshot ML): `oldPriceCents: number|null`, `couponText: string` (texto bruto do cupom
  da página, `''` sem cupom).
- Produces: `parseCouponText(text) -> { type:'percent'|'fixed', value:number, minimum?:number,
  maximum?:number, eligibility?:string } | { eligibility?:string } | null` — valores em reais;
  objeto sem `type` = cupom existe mas não dá para calcular; `null` = texto vazio.

- [ ] **Step 1: Capture fixtures.** Com o Offer rodando e a extensão pareada, abra 3 produtos reais
  do ML (um com preço riscado, um com cupom "X% OFF", um com cupom de primeira compra/Méli+) e salve
  o retorno de `extractMarketDocument()` (console da aba) em `test/fixtures/ml-product-*.json`.
  Inclua no extrator, antes de salvar: `state` = JSON de `window.__PRELOADED_STATE__` ou do
  `<script id="__PRELOADED_STATE__">` quando existir (só os ramos de preço, cupom e estoque, para o
  fixture não passar de 50 KB) e `couponTexts` = textos visíveis dos blocos de cupom da página.
- [ ] **Step 2: Write failing tests:**
  - `test/payment.test.mjs`: `prices` com `{kind:'old', fraction:'119'}` e total `73,90` →
    `oldPriceCents === 11900`; `kind:'old'` de `70` com total `73,90` → `oldPriceCents === null`;
    cada fixture real → `oldPriceCents` e `couponText` iguais ao que a página mostrava (anote os
    valores esperados ao capturar).
  - `test/page-coupon.test.mjs`: `'10% OFF'` → `{type:'percent',value:10}`;
    `'R$ 20 OFF em compras acima de R$ 100'` → `{type:'fixed',value:20,minimum:100}`;
    `'15% OFF até R$ 30 · primeira compra'` → `{type:'percent',value:15,maximum:30,eligibility:'primeira compra'}`;
    `'Cupom Méli+ disponível'` → `{eligibility:'Méli+'}`; `''` → `null`.
  Eligibility reconhece: `primeira compra`, `Méli+`, `cartão Mercado Pago`, `Mercado Pago`.
- [ ] **Step 3:** run → FAIL.
- [ ] **Step 4: Implement.** `snapshotFromDocument`: estado embutido primeiro (`fromEmbeddedState`,
  função pura no mesmo arquivo, mapeando o que o fixture mostrou), DOM como plano B. Preço antigo =
  menor `kind:'old'` em R$ maior que `price`. `couponText` = primeiro texto de cupom do estado ou de
  `couponTexts`. O preço "Por" continua excluindo contexto condicionado (regex `restricted` atual).
  `parseCouponText` em `src/domain/page-coupon.mjs`.
- [ ] **Step 5:** `npm run verify` → PASS (o build regenera `extension/capture.js`).
- [ ] **Step 6: Commit** `feat: leitura do preço antigo e do cupom no Mercado Livre`.

### Task 3: Amazon e Shopee leem "De" e cupom

**Files:**
- Modify: `extension/store-adapters.js` (`readProduct`)
- Create: `test/fixtures/amazon-product-*.html`, `test/fixtures/shopee-product-*.html`
- Test: `test/extension.test.mjs` (já roda `readProduct` em DOM de teste)

**Interfaces:**
- Produces (observação Amazon/Shopee): mesmos campos `oldPriceCents`, `couponText` da Task 2.

- [ ] **Step 1: Capture fixtures** de 2 produtos reais por loja (com riscado e com cupom), cortando o
  HTML para `main`/`#dp-container` e os `<script type="application/ld+json">`.
- [ ] **Step 2: Write failing tests:** cada fixture → `priceCents`, `oldPriceCents`, `couponText` e
  `stockStatus` esperados. Amazon: riscado de `.basisPrice .a-offscreen` / `.a-text-price .a-offscreen`
  dentro do bloco de preço; cupom em `#couponBadge`/`#promoPriceBlockMessage`/texto
  "Aplicar cupom de …". Riscado igual ou menor que o preço → `null`.
- [ ] **Step 3:** run → FAIL.
- [ ] **Step 4: Implement.** `ld+json` primeiro (preço, disponibilidade), seletores por loja como
  plano B, usando os seletores que os fixtures mostraram. Shopee: trocar os `data-testid` genéricos
  pelos seletores reais do fixture.
- [ ] **Step 5:** `npm run verify` → PASS.
- [ ] **Step 6: Commit** `feat: Amazon e Shopee leem preço antigo e cupom`.

### Task 4: Oferta guarda "De" e cupom da página

**Files:**
- Modify: `src/application/platform.mjs` (`observe` → `createObservedOffer`),
  `src/domain/pricing.mjs` (`couponPrice`), `src/infrastructure/platform-schema.mjs` (migração 8)
- Test: `test/platform.test.mjs`, `test/messages.test.mjs`

**Interfaces:**
- Consumes: `oldPriceCents`, `couponText` (Tasks 2–3); `parseCouponText` (Task 2).
- Produces: `offers.page_coupon TEXT NOT NULL DEFAULT ''` (texto bruto) e `coupon_rules` com
  `{type,value,minimum,maximum,eligibility}` quando calculável; `couponPrice(price, '', rules)`
  calcula sem código.

- [ ] **Step 1: Write failing tests** (`test/platform.test.mjs`, via fixture/observação simulada):
  - observação com `oldPriceCents:11900, priceCents:7390, couponText:'10% OFF'` → oferta com
    `old_price_cents 11900`, `final_price_cents 6651`, `page_coupon '10% OFF'`.
  - `couponText:'Cupom Méli+ disponível'` → `final_price_cents === price_cents`,
    `JSON.parse(coupon_rules).eligibility === 'Méli+'`.
  - `couponPrice(10000, '', {type:'percent',value:10})` → `final 9000`.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3: Implement.** Migração 8: `ALTER TABLE offers ADD COLUMN page_coupon TEXT NOT NULL DEFAULT ''`.
  `createObservedOffer` passa `oldPrice: o.oldPriceCents/100` (quando não nulo), `couponRules` de
  `parseCouponText`, `pageCoupon`. `couponPrice`: com `rules.type` calcula mesmo sem `code`; regras
  sem `type` → `final = price`. `createOffer` grava `page_coupon`.
- [ ] **Step 4:** `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat: oferta guarda preço antigo e cupom lidos na página`.

### Task 5: Mensagem nova

**Files:**
- Modify: `src/domain/messages.mjs` (`formatOfferMessage`; novos `shortTitle`, `shortMoney`)
- Test: `test/messages.test.mjs` (substitui as asserções do formato antigo)

**Interfaces:**
- Produces: `shortTitle(title: string) -> string`; `shortMoney(cents: number) -> string`.

- [ ] **Step 1: Write failing tests** — mensagem exata:
  ```
  Kit 6 Pratos Rasos de Vidro 26cm Nadir

  De: R$ 119 | Por: R$ 73,90 no Pix 🔥
  🎟 Com o cupom da página: R$ 66,51

  🛒 https://meli.la/1HJFSrP
  ```
  para `{title:'Kit 6 Pratos Rasos de Vidro 26cm Nadir', old_price_cents:11900, price_cents:7390,
  price_condition:'Pix', final_price_cents:6651, page_coupon:'10% OFF', coupon_rules:'{"type":"percent","value":10}', affiliate_url:'https://meli.la/1HJFSrP'}`.
  Outros casos:
  - sem `old_price_cents` → linha `Por: R$ 73,90 no Pix` (sem "De", sem 🔥);
  - `eligibility:'primeira compra'` → `🎟 Com cupom de primeira compra: R$ 66,51`;
  - `page_coupon` sem regra calculável → `🎟 Cupom disponível na página`;
  - cupom manual com código (`coupon:'MELI20'`) mantém `🎟 Cupom: *MELI20*` e `Com cupom: …`;
  - `variant` preenchido não aparece; não existe a linha "Link afiliado • …";
  - `shortTitle('Fone Bluetooth JBL Tune 520BT Sem Fio Com Microfone - Preto Original Envio Imediato')`
    → `'Fone Bluetooth JBL Tune 520BT Sem Fio Com Microfone'` (corta no primeiro ` - `/` | ` quando
    sobra ≥ 15 caracteres; depois, no máximo 60 caracteres em limite de palavra, sem `…`, sem
    terminar em `de|com|para|e|-`);
  - `shortMoney(11900)` → `'R$ 119'`, `shortMoney(7390)` → `'R$ 73,90'`.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3: Implement** em `src/domain/messages.mjs`. Condição de pagamento usa o mapa `payment`
  atual. Nota (`offer.note`) diferente da condição continua antes do link.
- [ ] **Step 4:** `npm run verify` → PASS; ajustar testes de outros arquivos que asseriam o formato
  antigo (`grep -rn "Link afiliado" test`).
- [ ] **Step 5: Commit** `feat: mensagem comercial com De/Por e cupom`.

---

## Entrega 2 — nichos, nota e descarte

### Task 6: Catálogo de nichos e nota

**Files:**
- Create: `src/domain/niches.mjs`, `src/domain/offer-score.mjs`
- Test: `test/niches.test.mjs`, `test/offer-score.test.mjs`

**Interfaces:**
- Produces: `NICHES: Array<{ id, label, words: string[], search: string[], sources: Array<{label,url}> }>`;
  `classifyNiches(title) -> string[]`;
  `scoreOffer({ title, marketplace, priceCents, oldPriceCents, hasCoupon, imageUrl, lowestPrice=false }) -> { score, parts: Array<{name,points,max}> }`.

- [ ] **Step 1: Write failing tests:**
  - `NICHES` tem os 14 ids do pega-oferta: `tech, celulares, games, casa, beleza, moda, fitness,
    bebes, brinquedos, pet, mercado, ferramentas, auto, livros` (viagem fica fora: não é produto de
    loja), cada um com `search.length` entre 3 e 5.
  - `classifyNiches('Air Fryer Mondial 4L')` inclui `'casa'`; `classifyNiches('xyz')` → `[]`.
  - `scoreOffer` com desconto 60%, riscado, cupom, imagem https, `mercadolivre`, título de 30
    caracteres → `score 100`; desconto 30% → parte Desconto = 25; `shopee` → parte Loja = 5;
    `lowestPrice:true` soma parte "Menor preço" 10 e o total fica limitado a 100.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3: Implement.** `words` e `sources` copiados de `pega-oferta/src/lib/nichos.ts`;
  `search` escolhido entre as `words` (termos que dão boa busca na loja). Pesos de
  `pega-oferta/src/lib/nota-oferta.ts` (Desconto 50 até 60%; Preço antigo 10; Cupom 10; Foto 10;
  Loja 10 para mercadolivre/amazon, 5 para shopee; Título 15–140 caracteres 10).
- [ ] **Step 4:** `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat: catálogo de nichos e nota da oferta`.

### Task 7: Filtros por grupo no lugar do tema

**Files:**
- Create: `src/domain/group-filter.mjs`
- Modify: `src/infrastructure/platform-schema.mjs` (migração 9), `src/domain/automatic.mjs`
  (`checkAutomaticDelivery`), `src/application/platform.mjs` (`observe` deixa de filtrar por faixa
  do tema; `offers` ganha `niches` e `score` ao nascer; `saveGroup`, `groups()`, `offerStatus`)
- Test: `test/group-filter.test.mjs`, `test/automatic.test.mjs`, `test/platform.test.mjs`

**Interfaces:**
- Consumes: `classifyNiches`, `scoreOffer` (Task 6).
- Produces: colunas em `destination_groups`: `niches TEXT '[]'`, `stores TEXT '["mercadolivre","amazon","shopee"]'`,
  `min_cents INTEGER 0`, `max_cents INTEGER NULL`, `min_discount INTEGER 20`, `min_score INTEGER 0`;
  em `offers`: `niches TEXT '[]'`, `score INTEGER`.
  `groupDiscardReason(group, offer) -> string|null`.

- [ ] **Step 1: Write failing tests:**
  - `groupDiscardReason`: nicho fora → `'Fora do nicho do grupo'`; grupo sem nichos aceita qualquer
    nicho; loja fora → `'Loja fora do grupo'`; preço fora → `'Preço R$ X fora da faixa do grupo'`;
    desconto 10% com mínimo 20 → `'Desconto 10% (mínimo 20%)'`; nota 30 com mínimo 50 →
    `'Nota 30 (mínimo 50)'`; tudo certo → `null`. Desconto = `old_price_cents` vs
    `final_price_cents ?? price_cents`.
  - Migração 9 com um tema `{keywords:['air fryer'], min_cents:5000, max_cents:null,
    stores:['mercadolivre','amazon'], group_ids:['g1']}` → grupo `g1` com `min_cents 5000`,
    `max_cents NULL`, `stores ['mercadolivre','amazon']`; tema continua na tabela. Dois temas no
    mesmo grupo → faixa mais larga e união das lojas.
  - `checkAutomaticDelivery` não exige mais tema: oferta de browser sem tema que passa no
    `groupDiscardReason` → `allowed:true`; motivo do descarte vira o `reason`.
  - Oferta cujo título não contém a palavra do tema, mas passa no filtro do grupo → é entregue
    (antes era barrada por `titleMatchesTopic`).
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3: Implement.** `titleMatchesTopic` e `automaticTopic` saem de `automatic.mjs` (ajuste
  quem importa). `observe` calcula `niches` e `score` ao criar a oferta e grava; o motivo do descarte
  por grupo aparece em `offerStatus`/`product_reads.reason`.
- [ ] **Step 4:** `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat: grupo escolhe nichos, desconto e nota mínimos`.

### Task 8: Busca por nicho e termos extras, no painel

**Files:**
- Modify: `src/application/platform.mjs` (`tick`), `src/http/server.mjs` (`/api/platform/groups`),
  `public/app.js`, `public/index.html` (se o formulário de grupo estiver lá)
- Test: `test/platform.test.mjs`, `test/http.test.mjs`

**Interfaces:**
- Consumes: `NICHES[].search` (Task 6), colunas da Task 7.
- Produces: jobs `search` com payload `{ keyword, niche }` (sem `topicId`) para cada termo de busca
  dos nichos dos grupos ativos, nas lojas do grupo; temas viram "Termos extras de busca".

- [ ] **Step 1: Write failing tests:** grupo ativo com `niches:['casa']`, lojas `['mercadolivre']`,
  loja pronta → `tick()` cria um job `search` por termo de `casa.search` só no ML; termo repetido em
  dois grupos gera um job só; `finishJob` de search sem `topic_id` cria jobs `product` (hoje exige
  tema ativo). `POST /api/platform/groups` aceita e devolve `niches, stores, minCents, maxCents,
  minDiscount, minScore`; nicho desconhecido → 400.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3: Implement.** No painel, o grupo ganha: nichos (caixas com os 14 nomes), lojas, faixa
  de preço, desconto mínimo, nota mínima. A seção "Temas" passa a se chamar "Termos extras de
  busca", sem faixa nem lojas (vêm do grupo). A lista de leituras mostra o motivo do descarte.
- [ ] **Step 4:** `npm run verify` e `npm run test:ui` → PASS.
- [ ] **Step 5: Commit** `feat: busca por nicho e painel do grupo`.

---

## Entrega 3 — fontes de ofertas

### Task 9: Leitor de fontes

**Files:**
- Create: `src/infrastructure/offer-sources.mjs`
- Modify: `src/infrastructure/platform-schema.mjs` (migração 10)
- Create: `test/fixtures/telegram-preview.html`, `test/fixtures/promobit-category.html`
- Test: `test/offer-sources.test.mjs`

**Interfaces:**
- Produces: tabela `offer_sources(id INTEGER PRIMARY KEY, kind TEXT CHECK(kind IN ('telegram','promobit')),
  address TEXT NOT NULL UNIQUE, label TEXT NOT NULL, niche TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 0,
  last_read_at TEXT, last_error TEXT NOT NULL DEFAULT '')`, semeada (desligada) com as `sources` de
  `NICHES`;
  `telegramChannel(value) -> string|null`;
  `readSource(source, { fetchImpl }) -> Promise<Array<{ url: string, postedAt: string }>>` (links
  de loja do post mais novo para o mais velho, no máximo 10);
  `resolveStoreLink(url, { fetchImpl }) -> Promise<string|null>` (URL de produto da loja ou `null`).

- [ ] **Step 1: Save fixtures** reais de `https://t.me/s/<canal público de ofertas>` e de uma
  categoria do Promobit.
- [ ] **Step 2: Write failing tests:**
  - `telegramChannel('https://t.me/canal')`, `'@canal'`, `'t.me/s/canal'` → `'canal'`;
    `'t.me/+abc'` → `null`.
  - `readSource` com `fetchImpl` que devolve o fixture → links esperados, só ML/Amazon/Shopee,
    no máximo 10.
  - `resolveStoreLink('https://amzn.to/x')` segue redirecionamento até `amazon.com.br/dp/ASIN` e
    devolve `https://www.amazon.com.br/dp/ASIN` (sem `tag`); `meli.la` que cai em `/social/<perfil>`
    → extrai o produto em destaque do HTML da vitrine (lógica de
    `pega-oferta/src/lib/afiliado.ts`, regex `"url":"…/p/MLB…"`); link fora das três lojas → `null`.
  - Migração 10 semeia fontes com `enabled=0`.
- [ ] **Step 3:** run → FAIL.
- [ ] **Step 4: Implement.** Parser do Telegram baseado em `pega-oferta/src/lib/telegram-publico.ts`;
  Promobit: links "Ir para a loja" da página da categoria, resolvidos por `resolveStoreLink`.
  `fetch` com `User-Agent` de navegador comum, timeout 15 s, `redirect:'follow'`.
- [ ] **Step 5:** `npm run verify` → PASS.
- [ ] **Step 6: Commit** `feat: leitor de fontes de ofertas`.

### Task 10: Fontes no ciclo e no painel

**Files:**
- Modify: `src/application/platform.mjs` (`tick` → novo `async readSources()`), `src/app.mjs`
  (timer), `src/http/server.mjs` (`/api/sources`), `public/app.js`
- Test: `test/platform.test.mjs`, `test/http.test.mjs`

**Interfaces:**
- Consumes: `readSource`, `resolveStoreLink` (Task 9).
- Produces: `Platform#readSources({ fetchImpl }) -> Promise<{ jobs: number }>`; jobs `product` com
  payload `{ productUrl, sourceId }`; `GET /api/sources`, `POST /api/sources/:id` `{enabled}`,
  `POST /api/sources` `{kind, address, niche}`.

- [ ] **Step 1: Write failing tests:** fonte ligada lida há mais de 30 min → cria jobs `product`
  para links resolvidos, pulando produto com job pendente ou lido nas últimas 24 h
  (`platform_observations.observed_at`); fonte desligada não é lida; erro de leitura grava
  `last_error` em português e não derruba o ciclo; loja não pronta → link ignorado.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3: Implement.** `readSources` roda no mesmo timer de 30 s, uma fonte por vez, só com a
  operação ativa. Painel: aba "Fontes" com a lista, liga/desliga, adicionar canal do Telegram, último
  erro e hora da última leitura; aviso ao ligar: "Você assume os termos de uso deste site".
- [ ] **Step 4:** `npm run verify` e `npm run test:ui` → PASS.
- [ ] **Step 5: Commit** `feat: fontes de ofertas no ciclo e no painel`.

---

## Entrega 4 — histórico, monitor e Shopee

### Task 11: Histórico e monitor de preço

**Files:**
- Modify: `src/application/platform.mjs` (`observe`, `tick`), `src/infrastructure/platform-schema.mjs`
  (migração 11), `src/http/server.mjs` (`/api/monitors`), `public/app.js`
- Test: `test/price-history.test.mjs`, `test/http.test.mjs`

**Interfaces:**
- Consumes: tabela `price_history` (já existe), `scoreOffer({lowestPrice})` (Task 6).
- Produces: `Store#lowestPrice(marketplace, productKey, variant) -> { lowest:number|null, count:number }`;
  tabela `price_monitors(id INTEGER PRIMARY KEY, marketplace TEXT, product_url TEXT, product_key TEXT,
  target_cents INTEGER, enabled INTEGER DEFAULT 1, last_price_cents INTEGER, last_checked_at TEXT,
  created_at TEXT)`; jobs `product` com payload `{ productUrl, monitorId }`.

- [ ] **Step 1: Write failing tests:**
  - toda observação `product`/`refresh`/`validate` grava uma linha em `price_history`.
  - `lowestPrice` com 1 registro → `count 1`; oferta com 2+ registros e preço ≤ menor → nota com
    parte "Menor preço" 10; com 1 registro → 0.
  - monitor com alvo 5000 e leitura 5200 → sem oferta, leitura com motivo
    `'Monitor: R$ 52,00 acima do alvo R$ 50,00'`, `last_price_cents 5200`; leitura 4900 disponível
    → oferta criada (segue para os filtros do grupo).
  - `tick` cria job de monitor só para monitores ligados checados há mais de 6 h, no máximo 12 por
    ciclo.
  - `POST /api/monitors {productUrl, targetCents}` valida loja/produto; `DELETE /api/monitors/:id`
    desliga (`enabled=0`, não apaga).
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3: Implement.** Painel: aba "Monitor" com URL, preço alvo, último preço, menor preço
  visto e hora da última checagem.
- [ ] **Step 4:** `npm run verify` e `npm run test:ui` → PASS.
- [ ] **Step 5: Commit** `feat: histórico e monitor de preço`.

### Task 12: Link da Shopee pela API oficial

**Files:**
- Create: `src/infrastructure/shopee-affiliate.mjs`
- Modify: `src/application/platform.mjs` (novo `async completeJobWithApi`), `src/http/server.mjs`
  (`/api/bridge/result` chama o novo; `/api/settings/shopee-api`), `extension/browser-worker.js`
  (pula `open_affiliate`/`read_affiliate` quando `job.payload.apiLink === true`), `public/app.js`
- Test: `test/shopee-affiliate.test.mjs`, `test/platform.test.mjs`

**Interfaces:**
- Produces: `shopeeShortLink({ appId, secret, originUrl, fetchImpl, now }) -> Promise<string>`;
  `Platform#completeJobWithApi(id, result, { fetchImpl }) -> Promise<void>`; settings
  `shopee_api_app_id`, `shopee_api_secret`.

- [ ] **Step 1: Write failing tests:**
  - `shopeeShortLink` faz `POST https://open-api.affiliate.shopee.com.br/graphql` com corpo
    `{"query":"mutation{generateShortLink(input:{originUrl:\"<url>\",subIds:[]}){shortLink}}"}` e
    header `Authorization: SHA256 Credential=<appId>, Timestamp=<ts>, Signature=<sha256hex(appId+ts+payload+secret)>`
    (`ts` em segundos); devolve `shortLink`; resposta com `errors` → `Error('shopee_api_failed')`.
  - Com credenciais salvas, `addJob('shopee','product',…)` grava `apiLink:true` no payload;
    `completeJobWithApi` com observação sem `affiliateUrl` preenche o link da API e segue como
    `completeJob`; API falhando → job falha com motivo `'A API da Shopee recusou o pedido; o
    próximo job usa o gerador da página'` e a próxima leitura sai sem `apiLink` (setting
    `shopee_api_failed_at` válido por 1 h).
  - `GET /api/settings/shopee-api` nunca devolve o `secret`, só `{ configured, appId }`.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3: Implement** seguindo `pega-oferta/src/lib/shopee-api.ts`. Painel: em Configurações,
  "Shopee — API de afiliado": App ID, Secret, botão "Testar" (gera link de um produto conhecido).
- [ ] **Step 4:** `npm run verify` → PASS.
- [ ] **Step 5: Commit** `feat: link da Shopee pela API oficial de afiliado`.

### Task 13: Versão, instalação e checagem final

**Files:**
- Modify: `package.json` (6.1.0), `src/shared/version.mjs`, `extension/manifest.json` (0.5.0),
  `extension/README.md`, `README.md`
- Test: `npm run verify`, `npm run test:ui`

- [ ] **Step 1:** subir as versões e descrever no README: pasta do banco, nichos, fontes, monitor,
  API da Shopee.
- [ ] **Step 2:** `npm run verify` e `npm run test:ui` → PASS.
- [ ] **Step 3:** atualizar `C:\Users\user\Desktop\Offer\app` (`src`, `public`, `package.json`) e
  `Desktop\extensão`; reiniciar o Offer; conferir no log a linha "Banco copiado de …", WhatsApp
  conectado sem QR novo e `/api/health` com `dataDir` em `%LOCALAPPDATA%\Offer\data`.
- [ ] **Step 4: Commit** `chore: versão 6.1.0`.
