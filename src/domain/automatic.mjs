// Authorized destinations are the enabled groups; there is no second authorization list.
const groupEnabled = (store, id) =>
  Boolean(store.prepare('SELECT 1 FROM destination_groups WHERE id=? AND enabled=1').get(id));
// The topic's price range; max_cents null means no upper limit.
export function priceInTopic(price, topic) {
  return price >= topic.min_cents && (topic.max_cents === null || price <= topic.max_cents);
}
const words = (value) =>
  String(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
export function titleMatchesTopic(title, keywords) {
  const titleWords = new Set(words(title));
  return keywords.some((keyword) => {
    const tokens = words(keyword);
    return (
      tokens.length &&
      tokens.every(
        (token) =>
          titleWords.has(token) || (token.length > 3 && titleWords.has(token.replace(/s$/, ''))),
      )
    );
  });
}
export function automaticTopic(store, offer, destination) {
  if (!offer || offer.source !== 'browser' || offer.discarded_at) return null;
  const topics = store
    .prepare(
      'SELECT t.* FROM topics t JOIN offer_topics ot ON ot.topic_id=t.id WHERE ot.offer_id=? AND t.enabled=1 ORDER BY t.id',
    )
    .all(offer.id);
  return (
    topics.find(
      (t) =>
        JSON.parse(t.stores).includes(offer.marketplace) &&
        JSON.parse(t.group_ids).includes(destination) &&
        priceInTopic(offer.price_cents, t) &&
        titleMatchesTopic(offer.title, JSON.parse(t.keywords)),
    ) || null
  );
}
export function checkAutomaticDelivery(store, offer, destination) {
  if (!store.operationActive()) return { allowed: false, reason: 'Operação pausada' };
  if (!groupEnabled(store, destination))
    return { allowed: false, reason: 'Grupo desabilitado para envios' };
  if (!automaticTopic(store, offer, destination))
    return {
      allowed: false,
      reason: 'Oferta fora dos temas, lojas ou preços atuais',
    };
  return { allowed: true, reason: '' };
}
