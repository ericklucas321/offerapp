import { groupDiscardReason } from './group-filter.mjs';
// Authorized destinations are the enabled groups; there is no second authorization list.
const getGroup = (store, id) =>
  store.prepare('SELECT * FROM destination_groups WHERE id=? AND enabled=1').get(id);
// The topic's price range; max_cents null means no upper limit.
export function priceInTopic(price, topic) {
  return price >= topic.min_cents && (topic.max_cents === null || price <= topic.max_cents);
}
// Why an offer may not go automatically to a group, or null when it may.
export function automaticDiscardReason(group, offer) {
  if (!offer || offer.source !== 'browser' || offer.discarded_at)
    return 'Oferta não elegível para envio automático';
  return groupDiscardReason(group, offer);
}
export function checkAutomaticDelivery(store, offer, destination) {
  if (!store.operationActive()) return { allowed: false, reason: 'Operação pausada' };
  const group = getGroup(store, destination);
  if (!group) return { allowed: false, reason: 'Grupo desabilitado para envios' };
  const reason = automaticDiscardReason(group, offer);
  return reason ? { allowed: false, reason } : { allowed: true, reason: '' };
}
