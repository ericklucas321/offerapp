import { toCents, money } from './messages.mjs';
export function couponPrice(priceCents, code, rules, now = Date.now()) {
  if (!code && rules?.type === undefined) return { final: priceCents, condition: '' };
  if (!code && rules) {
    // Coupon shown on the store page. A conditional one never changes the "Por" price. The
    // page's own coupon price is trusted only for the price it was read against.
    if (rules.eligibility) return { final: priceCents, condition: '' };
    if ('priceCents' in rules) {
      const ok =
        Number.isSafeInteger(rules.priceCents) &&
        rules.priceCents > 0 &&
        rules.priceCents < priceCents &&
        rules.forPriceCents === priceCents;
      return { final: ok ? rules.priceCents : priceCents, condition: '' };
    }
  }
  if (!rules)
    return {
      final: priceCents,
      condition: code ? 'Confira as regras do cupom; desconto não calculado.' : '',
    };
  const { type, value, minimum = 0, maximum, expiresAt } = rules;
  if (
    !['percent', 'fixed'].includes(type) ||
    !Number.isFinite(Number(value)) ||
    Number(value) <= 0 ||
    (type === 'percent' && Number(value) > 100)
  )
    throw new Error('invalid_coupon');
  if (
    !Number.isFinite(toCents(minimum)) ||
    toCents(minimum) < 0 ||
    (maximum != null && (!Number.isFinite(toCents(maximum)) || toCents(maximum) <= 0))
  )
    throw new Error('invalid_coupon');
  if (expiresAt && !Number.isFinite(Date.parse(expiresAt))) throw new Error('invalid_coupon');
  if (expiresAt && Date.parse(expiresAt) <= now) throw new Error('coupon_expired');
  if (priceCents < toCents(minimum))
    return {
      final: priceCents,
      condition: `Cupom não aplicado: esta oferta está abaixo da compra mínima de ${money(toCents(minimum))}.`,
    };
  let discount =
    type === 'percent' ? Math.round((priceCents * Number(value)) / 100) : toCents(value);
  if (maximum != null) discount = Math.min(discount, toCents(maximum));
  const details = [];
  if (toCents(minimum) > 0) details.push(`Compra mínima: ${money(toCents(minimum))}.`);
  if (maximum != null) details.push(`Desconto limitado a ${money(toCents(maximum))}.`);
  if (expiresAt)
    details.push(
      `Válido até ${new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' }).format(new Date(expiresAt))} (Brasília).`,
    );
  if (rules.conditions) details.push(String(rules.conditions).trim());
  details.push('Sujeito à elegibilidade e disponibilidade no checkout.');
  return { final: Math.max(0, priceCents - discount), condition: details.join(' ') };
}
