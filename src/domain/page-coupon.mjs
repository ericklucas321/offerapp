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
