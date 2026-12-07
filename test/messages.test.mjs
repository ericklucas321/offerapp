import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatOfferMessage, shortTitle, shortMoney } from '../src/domain/messages.mjs';
import { couponPrice } from '../src/domain/pricing.mjs';
import { Store } from '../src/infrastructure/repository.mjs';
const offer = {
  marketplace: 'mercadolivre',
  title: 'Organizador de cozinha',
  price_cents: 8000,
  old_price_cents: 10000,
  affiliate_url: 'https://meli.la/exemplo',
  note: '',
};
const pageOffer = {
  title: 'Kit 6 Pratos Rasos de Vidro 26cm Nadir',
  old_price_cents: 11900,
  price_cents: 7390,
  price_condition: 'Pix',
  final_price_cents: 6651,
  page_coupon: '10% OFF',
  coupon_rules: '{"type":"percent","value":10}',
  affiliate_url: 'https://meli.la/1HJFSrP',
};
test('mensagem comercial exata com De/Por e cupom da página', () => {
  assert.equal(
    formatOfferMessage(pageOffer),
    [
      'Kit 6 Pratos Rasos de Vidro 26cm Nadir',
      '',
      'De: R$ 119 | Por: R$ 73,90 no Pix 🔥',
      '🎟 Com o cupom da página: R$ 66,51',
      '',
      '🛒 https://meli.la/1HJFSrP',
    ].join('\n'),
  );
});
test('sem preço antigo: sem De e sem fogo', () => {
  const message = formatOfferMessage({ ...pageOffer, old_price_cents: null });
  assert.match(message, /\nPor: R\$ 73,90 no Pix\n/);
  assert.doesNotMatch(message, /De:|🔥/);
});
test('cupom com elegibilidade', () => {
  const message = formatOfferMessage({
    ...pageOffer,
    final_price_cents: 7390,
    coupon_rules: JSON.stringify({
      type: 'percent',
      value: 10,
      eligibility: 'primeira compra',
      priceCents: 6651,
      forPriceCents: 7390,
    }),
  });
  assert.match(message, /🎟 Com cupom de primeira compra: R\$ 66,51/);
});
test('forma da Task 4: priceCents válido para o preço atual', () => {
  const message = formatOfferMessage({
    ...pageOffer,
    old_price_cents: null,
    price_cents: 75905,
    final_price_cents: 75905,
    coupon_rules: JSON.stringify({
      type: 'percent',
      value: 12,
      priceCents: 66905,
      forPriceCents: 75905,
      eligibility: null,
    }),
  });
  assert.match(message, /🎟 Com o cupom da página: R\$ 669,05/);
});
test('regra de cupom obsoleta com elegibilidade cai para cupom disponível', () => {
  const message = formatOfferMessage({
    ...pageOffer,
    price_cents: 75905,
    final_price_cents: 75905,
    coupon_rules: JSON.stringify({
      priceCents: 66905,
      forPriceCents: 80000,
      eligibility: 'primeira compra',
    }),
  });
  assert.match(message, /🎟 Cupom disponível na página/);
  assert.doesNotMatch(message, /669|R\$ 66/);
});
test('page_coupon sem regra calculável', () => {
  const message = formatOfferMessage({ ...pageOffer, coupon_rules: '{}', final_price_cents: 7390 });
  assert.match(message, /🎟 Cupom disponível na página/);
});
test('sem cupom da página e sem regra: sem linha de cupom', () => {
  const message = formatOfferMessage({
    ...pageOffer,
    page_coupon: '',
    coupon_rules: null,
    final_price_cents: 7390,
  });
  assert.doesNotMatch(message, /🎟/);
});
test('cupom manual com código mantém formato; variante e rodapé afiliado ausentes', () => {
  const message = formatOfferMessage({
    ...pageOffer,
    page_coupon: '',
    coupon_rules: null,
    coupon: 'MELI20',
    variant: 'Cor:Prateado',
  });
  assert.match(message, /🎟 Cupom: \*MELI20\*/);
  assert.match(message, /Com cupom: \*R\$.*66,51\*/);
  assert.doesNotMatch(message, /Prateado|Link afiliado/);
});
test('shortTitle e shortMoney', () => {
  assert.equal(
    shortTitle(
      'Fone Bluetooth JBL Tune 520BT Sem Fio Com Microfone - Preto Original Envio Imediato',
    ),
    'Fone Bluetooth JBL Tune 520BT Sem Fio Com Microfone',
  );
  const long = shortTitle(
    'Cafeteira Italiana Premium Moka 6 Xícaras 300ml Alumínio Café Expresso Manual Casa Portátil Compacta',
  );
  assert.ok(long.length <= 60);
  assert.doesNotMatch(long, /…|\s(de|com|para|e|-)$/i);
  assert.equal(shortMoney(11900), 'R$ 119');
  assert.equal(shortMoney(7390), 'R$ 73,90');
});
test('condições específicas de parcelamento permanecem explícitas e preço anunciado não vira Pix', () => {
  assert.match(
    formatOfferMessage({ ...offer, price_condition: 'Parcelado em 10x sem juros (preço total)' }),
    /10x sem juros \(preço total\)/,
  );
  assert.doesNotMatch(
    formatOfferMessage({ ...offer, price_condition: 'Preço anunciado' }),
    /no Pix|Pagamento:/,
  );
});
test('cupom sem regras não promete preço final e informa elegibilidade', () => {
  const result = couponPrice(8000, 'TESTE', null);
  const message = formatOfferMessage({
    ...offer,
    coupon: 'TESTE',
    final_price_cents: result.final,
    coupon_condition: result.condition,
  });
  assert.match(message, /Cupom: \*TESTE\*/);
  assert.doesNotMatch(message, /Com cupom:/);
  assert.match(message, /desconto não calculado/);
});
test('cupom mostra estimativa, mínimo, teto e validade em Brasília', () => {
  const rules = {
    type: 'percent',
    value: 20,
    minimum: 50,
    maximum: 10,
    expiresAt: '2099-01-01T15:00:00Z',
    conditions: 'Para contas elegíveis.',
  };
  const price = couponPrice(8000, 'TESTE', rules);
  assert.equal(price.final, 7000);
  const message = formatOfferMessage({
    ...offer,
    coupon: 'TESTE',
    final_price_cents: price.final,
    coupon_condition: price.condition,
  });
  assert.match(message, /Com cupom: \*R\$.*70,00\* \(estimativa\)/);
  assert.match(message, /Compra mínima: R\$.*50,00/);
  assert.match(message, /Desconto limitado a R\$.*10,00/);
  assert.match(message, /01\/01\/2099.*12:00.*Brasília/);
  assert.match(message, /Sujeito à elegibilidade/);
});
test('oferta abaixo do mínimo não apresenta desconto do cupom', () => {
  const price = couponPrice(8000, 'TESTE', { type: 'fixed', value: 10, minimum: 100 });
  assert.equal(price.final, 8000);
  assert.match(price.condition, /Cupom não aplicado.*100,00/);
});
test('prévia de oferta salva recalcula condições sem alterar registro; cupom expirado não promete desconto', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-messages-'));
  const store = new Store({ dataDir });
  t.after(() => {
    store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const saved = store.createOffer({
    title: 'Oferta com cupom',
    affiliateUrl: 'https://meli.la/preview',
    affiliateConfirmed: true,
    price: 80,
    coupon: 'TESTE',
    couponRules: { type: 'fixed', value: 10, minimum: 50, maximum: 10 },
  });
  const before = JSON.stringify(store.getOffer(saved.id));
  assert.match(store.messageFor(saved), /Compra mínima:/);
  assert.equal(JSON.stringify(store.getOffer(saved.id)), before);
  const expired = {
    ...saved,
    coupon_rules: JSON.stringify({ type: 'fixed', value: 10, expiresAt: '2020-01-01' }),
  };
  const message = store.messageFor(expired);
  assert.match(message, /Cupom expirado/);
  assert.doesNotMatch(message, /Com cupom:/);
});

test('couponPrice calcula cupom da página sem código', () => {
  assert.equal(couponPrice(10000, '', { type: 'percent', value: 10 }).final, 9000);
  assert.equal(couponPrice(10000, '', {}).final, 10000);
  assert.equal(
    couponPrice(10000, '', { type: 'percent', value: 10, eligibility: 'Méli+' }).final,
    10000,
  );
});
