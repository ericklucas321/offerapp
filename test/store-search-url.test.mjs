import test from 'node:test';
import assert from 'node:assert/strict';
import { STORE_ADAPTERS } from '../extension/store-adapters.js';

const ml = STORE_ADAPTERS.mercadolivre;

test('busca do Mercado Livre usa o filtro de desconto da loja', () => {
  assert.equal(
    ml.search('air fryer', { minDiscount: 20 }),
    'https://lista.mercadolivre.com.br/air-fryer_Discount_20-100_NoIndex_True',
  );
  // A loja só oferece faixas fixas: arredonda para baixo, nunca pede mais que o grupo.
  assert.equal(
    ml.search('cafeteira', { minDiscount: 22 }),
    'https://lista.mercadolivre.com.br/cafeteira_Discount_20-100_NoIndex_True',
  );
  assert.equal(
    ml.search('cafeteira', { minDiscount: 90 }),
    'https://lista.mercadolivre.com.br/cafeteira_Discount_70-100_NoIndex_True',
  );
});

test('sem desconto mínimo, a busca do Mercado Livre fica sem filtro', () => {
  for (const minDiscount of [undefined, 0, 9])
    assert.equal(
      ml.search('cafeteira', { minDiscount }),
      'https://lista.mercadolivre.com.br/cafeteira',
    );
  assert.equal(ml.search('cafeteira'), 'https://lista.mercadolivre.com.br/cafeteira');
});
