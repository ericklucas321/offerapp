// Reads the raw coupon text a store page shows. Values are in reais. The page text is the only
// source: nothing here activates or applies a coupon.
const eligibilities = [
  [/primeira\s+compra/i, 'primeira compra'],
  [/m[eé]li\s*\+/i, 'Méli+'],
  [/cart[aã]o\s+(?:do\s+)?mercado\s*pago/i, 'cartão Mercado Pago'],
  [/mercado\s*pago/i, 'Mercado Pago'],
];
const amount = String.raw`(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:,\d{1,2})?)`;
const reais = (s) => Number(s.replaceAll('.', '').replace(',', '.'));
const find = (text, pattern) => {
  const m = text.match(pattern);
  return m ? reais(m[1]) : null;
};
const fixedOff = new RegExp(String.raw`R\$\s*${amount}\s*(?:de\s+)?off\b`, 'i');
const fixedCupom = new RegExp(String.raw`cupom\s+de\s+R\$\s*${amount}`, 'i');
const minimumRe = new RegExp(
  String.raw`(?:acima\s+de|a\s+partir\s+de|compras\s+de|m[ií]nim[oa]\s+(?:de\s+)?)\s*R\$\s*${amount}`,
  'i',
);
const maximumRe = new RegExp(String.raw`at[eé]\s+R\$\s*${amount}`, 'i');

export function parseCouponText(text) {
  const raw = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return null;
  const result = {};
  const percent = raw.match(/(\d{1,3}(?:[.,]\d+)?)\s*%\s*(?:de\s+)?off\b/i);
  const fixed = find(raw, fixedOff) ?? find(raw, fixedCupom);
  if (percent) {
    result.type = 'percent';
    result.value = Number(percent[1].replace(',', '.'));
  } else if (fixed !== null) {
    result.type = 'fixed';
    result.value = fixed;
  }
  if (result.type) {
    const minimum = find(raw, minimumRe);
    const maximum = find(raw, maximumRe);
    if (minimum !== null) result.minimum = minimum;
    if (maximum !== null) result.maximum = maximum;
  }
  const eligibility = eligibilities.find(([re]) => re.test(raw));
  if (eligibility) result.eligibility = eligibility[1];
  return result;
}

const labelPrice = new RegExp(String.raw`R\$\s*${amount}\s*(?:no\s+pix\s+)?com\s+cupom`, 'i');

// What an observation read from the store page, in the shape an offer stores. The coupon price
// is the value the page writes ("R$ 669,05 com Cupom") and only computed when the page gives
// none. A coupon with an eligibility never changes the "Por" price; it is kept for the message.
export function observedPageFields(o) {
  const price = o.priceCents;
  const oldPrice =
    Number.isSafeInteger(o.oldPriceCents) && o.oldPriceCents > price ? o.oldPriceCents / 100 : null;
  const couponText =
    typeof o.couponText === 'string' ? o.couponText.replace(/\s+/g, ' ').trim().slice(0, 1000) : '';
  const pc = o.pageCoupon;
  const valid =
    pc &&
    (pc.mode === 'fixed' || pc.mode === 'percent') &&
    Number.isFinite(pc.value) &&
    pc.value > 0;
  if (!valid) return { oldPrice, pageCoupon: couponText, couponRules: couponText ? {} : null };
  const label = String(pc.label || '');
  const eligibility = pc.eligibility ?? parseCouponText(couponText)?.eligibility ?? null;
  const minimumCents = Number.isFinite(pc.minimumCents) ? pc.minimumCents : null;
  let couponCents = null;
  const written = find(label, labelPrice);
  if (written !== null) couponCents = Math.round(written * 100);
  else if (Number.isFinite(pc.baseCents) && pc.baseCents > 0) {
    let discount =
      pc.mode === 'percent'
        ? Math.round((pc.baseCents * pc.value) / 100)
        : Math.round(pc.value * 100);
    if (Number.isFinite(pc.cap) && pc.cap > 0)
      discount = Math.min(discount, Math.round(pc.cap * 100));
    couponCents = pc.baseCents - discount;
  }
  if (
    !Number.isSafeInteger(couponCents) ||
    couponCents <= 0 ||
    couponCents >= price ||
    (minimumCents !== null && price < minimumCents)
  )
    couponCents = null;
  return {
    oldPrice,
    pageCoupon: couponText || label,
    couponRules: {
      type: pc.mode,
      value: pc.value,
      maximum: Number.isFinite(pc.cap) ? pc.cap : null,
      minimumCents,
      eligibility,
      label,
      priceCents: couponCents,
      forPriceCents: price,
    },
  };
}
