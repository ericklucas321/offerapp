import test from 'node:test';
import assert from 'node:assert/strict';
import { NICHES, classifyNiches } from '../src/domain/niches.mjs';

test('catalog has the 14 store-product niches, each with 3 to 5 search terms', () => {
  assert.deepEqual(
    NICHES.map((n) => n.id),
    [
      'tech',
      'celulares',
      'games',
      'casa',
      'beleza',
      'moda',
      'fitness',
      'bebes',
      'brinquedos',
      'pet',
      'mercado',
      'ferramentas',
      'auto',
      'livros',
    ],
  );
  for (const n of NICHES) {
    assert.ok(n.search.length >= 3 && n.search.length <= 5, n.id);
    assert.ok(n.label && n.sources.length > 0, n.id);
    for (const term of n.search)
      assert.ok(n.words.includes(term) || n.words.includes(`${term}!`), `${n.id}:${term}`);
    for (const s of n.sources) assert.ok(s.label && s.url.startsWith('https://'));
  }
});

test('classifyNiches matches by title', () => {
  assert.ok(classifyNiches('Air Fryer Mondial 4L').includes('casa'));
  assert.deepEqual(classifyNiches('xyz'), []);
});

test('classifyNiches ignores accents and case', () => {
  assert.ok(classifyNiches('PLACA DE VÍDEO RTX').includes('tech'));
  assert.ok(classifyNiches('Ração Golden 15kg').includes('pet'));
});

test('classifyNiches respects word boundaries for short words', () => {
  assert.ok(!classifyNiches('Peteca colorida').includes('pet'));
  assert.ok(classifyNiches('Coleira Pet grande').includes('pet'));
  assert.ok(!classifyNiches('Cachecol de lã').includes('tech'));
});
