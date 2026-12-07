// What a group accepts: niches, stores, price range, minimum discount and minimum score.
// Returns the reason an offer is out of the group, or null when it passes.
import { classifyNiches } from './niches.mjs';
import { scoreOffer } from './offer-score.mjs';
import { money } from './messages.mjs';

// Group and offer rows keep lists as JSON text; callers may also pass parsed arrays.
const list = (value) => {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

// Price the buyer pays: the unconditional coupon price when there is one.
export const offerPriceCents = (offer) => offer.final_price_cents ?? offer.price_cents;

export function offerDiscount(offer) {
  const price = offerPriceCents(offer);
  const old = offer.old_price_cents;
  if (!(price > 0) || !(old > price)) return 0;
  return Math.round((1 - price / old) * 100);
}

// Niches and score are stored when the offer is created; offers older than that
// (niches '[]', empty score detail) are worked out here from the title and price fields.
export function offerNiches(offer) {
  const stored = list(offer.niches);
  return stored.length ? stored : classifyNiches(offer.title);
}

export function offerScore(offer) {
  // Offers saved before scoring have score 0 and an empty detail (nothing writes the detail
  // yet, so a stored non-zero score is trusted): work the score out now.
  const unscored =
    offer.score === null ||
    offer.score === undefined ||
    (offer.score === 0 && (offer.score_detail === '' || offer.score_detail === '{}'));
  if (!unscored) return offer.score;
  return scoreOffer({
    title: offer.title,
    marketplace: offer.marketplace,
    priceCents: offerPriceCents(offer),
    oldPriceCents: offer.old_price_cents,
    hasCoupon: Boolean(offer.page_coupon || offer.coupon),
    imageUrl: offer.image_url,
    lowestPrice: false,
  }).score;
}

export function groupDiscardReason(group, offer) {
  const niches = list(group.niches);
  if (niches.length && !offerNiches(offer).some((n) => niches.includes(n)))
    return 'Fora do nicho do grupo';
  if (!list(group.stores).includes(offer.marketplace)) return 'Loja fora do grupo';
  const price = offerPriceCents(offer);
  if (price < group.min_cents || (group.max_cents !== null && price > group.max_cents))
    return `Preço ${money(price)} fora da faixa do grupo`;
  const discount = offerDiscount(offer);
  if (discount < group.min_discount) return `Desconto ${discount}% (mínimo ${group.min_discount}%)`;
  if (group.min_score > 0) {
    const score = offerScore(offer);
    if (score < group.min_score) return `Nota ${score} (mínimo ${group.min_score})`;
  }
  return null;
}
