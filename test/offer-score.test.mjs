import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreOffer } from '../src/domain/offer-score.mjs';

const base = {
  title: 'Fritadeira Air Fryer 4L Preta',
  marketplace: 'mercadolivre',
  priceCents: 4000,
  oldPriceCents: 10000,
  hasCoupon: true,
  imageUrl: 'https://img.example/a.jpg',
};
const part = (r, name) => r.parts.find((p) => p.name === name);

test('full marks: 60% off, old price, coupon, photo, big store, clear title', () => {
  assert.equal(base.title.length >= 15, true);
  const r = scoreOffer({ ...base, title: 'x'.repeat(30) });
  assert.equal(r.score, 100);
  assert.deepEqual(
    r.parts.map((p) => p.name),
    ['Desconto', 'Preço antigo', 'Cupom', 'Foto', 'Loja', 'Título'],
  );
});

test('30% off gives 25 discount points', () => {
  const r = scoreOffer({ ...base, priceCents: 7000 });
  assert.deepEqual(part(r, 'Desconto'), { name: 'Desconto', points: 25, max: 50 });
});

test('shopee store gives 5, unknown store 0', () => {
  assert.equal(part(scoreOffer({ ...base, marketplace: 'shopee' }), 'Loja').points, 5);
  assert.equal(part(scoreOffer({ ...base, marketplace: 'outra' }), 'Loja').points, 0);
});

test('missing data scores zero on its parts', () => {
  const r = scoreOffer({ title: 'curto', marketplace: 'amazon', priceCents: 5000 });
  assert.equal(part(r, 'Desconto').points, 0);
  assert.equal(part(r, 'Preço antigo').points, 0);
  assert.equal(part(r, 'Cupom').points, 0);
  assert.equal(part(r, 'Foto').points, 0);
  assert.equal(part(r, 'Título').points, 0);
  assert.equal(r.score, 10);
});

test('http image does not count as photo', () => {
  assert.equal(part(scoreOffer({ ...base, imageUrl: 'http://x/a.jpg' }), 'Foto').points, 0);
});

test('lowestPrice adds 10 and total is capped at 100', () => {
  const r = scoreOffer({ ...base, lowestPrice: true });
  assert.deepEqual(part(r, 'Menor preço'), { name: 'Menor preço', points: 10, max: 10 });
  assert.equal(r.score, 100);
  const low = scoreOffer({ ...base, priceCents: 7000, oldPriceCents: null, lowestPrice: true });
  assert.equal(low.score, 50);
  assert.equal(part(scoreOffer(base), 'Menor preço'), undefined);
});
