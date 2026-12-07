import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCouponText } from '../src/domain/page-coupon.mjs';

test('cupom percentual simples', () => {
  assert.deepEqual(parseCouponText('10% OFF'), { type: 'percent', value: 10 });
});
test('cupom fixo com mínimo', () => {
  assert.deepEqual(parseCouponText('R$ 20 OFF em compras acima de R$ 100'), {
    type: 'fixed',
    value: 20,
    minimum: 100,
  });
});
test('percentual com teto e elegibilidade', () => {
  assert.deepEqual(parseCouponText('15% OFF até R$ 30 · primeira compra'), {
    type: 'percent',
    value: 15,
    maximum: 30,
    eligibility: 'primeira compra',
  });
});
test('cupom sem valor calculável devolve só a elegibilidade', () => {
  assert.deepEqual(parseCouponText('Cupom Méli+ disponível'), { eligibility: 'Méli+' });
});
test('elegibilidade de cartão e Mercado Pago', () => {
  assert.equal(
    parseCouponText('5% OFF com cartão Mercado Pago').eligibility,
    'cartão Mercado Pago',
  );
  assert.equal(parseCouponText('R$ 10 OFF pagando com Mercado Pago').eligibility, 'Mercado Pago');
});
test('valores com milhar e centavos', () => {
  assert.deepEqual(parseCouponText('R$ 1.050,50 OFF acima de R$ 2.000'), {
    type: 'fixed',
    value: 1050.5,
    minimum: 2000,
  });
});
test('texto vazio ou só espaços é null; texto sem valor é objeto vazio', () => {
  assert.equal(parseCouponText(''), null);
  assert.equal(parseCouponText('   '), null);
  assert.equal(parseCouponText(undefined), null);
  assert.deepEqual(parseCouponText('Cupom disponível'), {});
});
