// Baseado em pega-oferta (MIT): src/lib/nota-oferta.ts
// Nota de 0 a 100 de uma oferta. Módulo puro: a tela e a esteira usam a mesma conta.

const BIG_STORES = new Set(['mercadolivre', 'amazon']);
const MEDIUM_STORES = new Set(['shopee']);

function discountPercent(priceCents, oldPriceCents) {
  if (!(priceCents > 0) || !(oldPriceCents > priceCents)) return 0;
  return Math.round((1 - priceCents / oldPriceCents) * 100);
}

export function scoreOffer({
  title,
  marketplace,
  priceCents,
  oldPriceCents,
  hasCoupon,
  imageUrl,
  lowestPrice = false,
}) {
  const discount = discountPercent(priceCents, oldPriceCents);
  const cleanTitle = String(title ?? '').trim();
  const parts = [
    // 60% ou mais de desconto já vale os 50 pontos.
    { name: 'Desconto', points: Math.round((Math.min(discount, 60) / 60) * 50), max: 50 },
    { name: 'Preço antigo', points: discount > 0 ? 10 : 0, max: 10 },
    { name: 'Cupom', points: hasCoupon ? 10 : 0, max: 10 },
    { name: 'Foto', points: /^https:\/\//i.test(imageUrl || '') ? 10 : 0, max: 10 },
    {
      name: 'Loja',
      points: BIG_STORES.has(marketplace) ? 10 : MEDIUM_STORES.has(marketplace) ? 5 : 0,
      max: 10,
    },
    {
      name: 'Título',
      points: cleanTitle.length >= 15 && cleanTitle.length <= 140 ? 10 : 0,
      max: 10,
    },
  ];
  if (lowestPrice) parts.push({ name: 'Menor preço', points: 10, max: 10 });
  const total = parts.reduce((sum, part) => sum + part.points, 0);
  return { score: Math.min(100, total), parts };
}
