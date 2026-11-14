import { RULES, repeatAllowed, publicationWindow } from './rules.mjs';
import { captureStock } from '../shared/capture-contract.mjs';
import { couponPrice } from './pricing.mjs';
import { normalizeImageUrl, detectMarketplace, extractProductKey } from './messages.mjs';
import { checkAutomaticDelivery } from './automatic.mjs';

export function checkOffer(offer, capture, now = Date.now()) {
  if (!offer) return { allowed: false, reason: 'Oferta não encontrada' };
  if (offer.source !== 'browser')
    return { allowed: false, reason: 'Oferta de versão anterior sem leitura pelo navegador' };
  if (offer.discarded_at) return { allowed: false, reason: 'Oferta descartada' };
  try {
    normalizeImageUrl(offer.marketplace, offer.image_url);
  } catch {
    return { allowed: false, reason: 'Revise a imagem da oferta; use uma imagem da própria loja' };
  }
  if (
    ['domain_only', 'product_id_match'].includes(offer.affiliate_validation) ||
    !offer.affiliate_url
  )
    return { allowed: false, reason: 'Confirme o link gerado na sua conta' };
  try {
    couponPrice(offer.price_cents, offer.coupon, JSON.parse(offer.coupon_rules || 'null'));
  } catch {
    return { allowed: false, reason: 'Cupom expirado ou inválido; revise a oferta' };
  }
  if (!capture || capture.stage !== 'product')
    return { allowed: false, reason: 'Aguardando leitura do produto pelo navegador' };
  if (
    capture.product_key !== offer.product_key ||
    capture.variant !== offer.variant ||
    (capture.product_url !== offer.product_url &&
      !(
        detectMarketplace(capture.product_url) === offer.marketplace &&
        extractProductKey(offer.marketplace, capture.product_url) === offer.product_key
      ))
  )
    return { allowed: false, reason: 'Produto ou variante mudou' };
  const at = capture.observed_at,
    stock = captureStock(capture);
  if (capture.price_cents !== offer.price_cents)
    return { allowed: false, reason: 'O preço mudou; aguardando nova leitura' };
  if (stock !== 'available')
    return {
      allowed: false,
      reason: stock === 'unavailable' ? 'Produto indisponível' : 'Confirme preço e estoque',
    };
  const age = now - Date.parse(at);
  if (!Number.isFinite(age) || age < 0 || age > RULES.freshnessMs)
    return { allowed: false, reason: 'Preço antigo; atualize a captura ou os dados' };
  return { allowed: true, reason: '' };
}
export class PublicationPolicy {
  constructor({ store, now = Date.now }) {
    Object.assign(this, { store, now });
  }
  ready(offer, destination = null) {
    if (
      offer &&
      this.store
        .prepare('SELECT state FROM store_connections WHERE marketplace=?')
        .get(offer.marketplace)?.state !== 'ready'
    )
      return {
        allowed: false,
        reason: 'Conexão da loja suspensa; valide novamente em Configurações',
      };
    if (offer && this.store.otherPendingProduct(offer, destination))
      return {
        allowed: false,
        reason: 'Já existe envio pendente ou incerto para este produto; confira antes de reenviar',
      };
    const check = checkOffer(offer, this.store.evidenceFor(offer), this.now());
    if (
      check.allowed &&
      !repeatAllowed(
        this.store.lastPublication(
          offer.product_key,
          offer.variant,
          destination,
          offer.marketplace,
        ),
        offer.final_price_cents ?? offer.price_cents,
        this.now(),
      )
    )
      return {
        allowed: false,
        reason: 'Publicado nas últimas 72 horas; exige queda adicional de 10%',
      };
    return check;
  }
  preflight(job) {
    if (this.store.publicationPaused()) return { allowed: false, reason: 'Envios pausados' };
    const cancel = (reason) => {
      this.store.blockDelivery(job.delivery_id, reason);
      return { allowed: false, reason };
    };
    const group = this.store
      .prepare('SELECT * FROM destination_groups WHERE id=?')
      .get(job.delivery_destination);
    if (!group?.enabled || group.revision !== job.group_revision)
      return cancel('Regras do grupo mudaram; o envio será reavaliado');
    if (job.mode !== 'automatic' || !job.approved_message)
      return cancel('Envio de versão anterior; não será realizado');
    const offer = this.store.getOffer(job.offer_id),
      meta = JSON.parse(job.approved_metadata || '{}');
    const automatic = checkAutomaticDelivery(this.store, offer, job.delivery_destination);
    if (!automatic.allowed) return cancel(automatic.reason);
    if (
      !offer ||
      offer.product_key !== meta.productKey ||
      offer.variant !== meta.variant ||
      offer.product_url !== meta.url ||
      offer.affiliate_url !== meta.affiliateUrl ||
      offer.title !== meta.title ||
      offer.note !== meta.note ||
      (meta.image !== undefined && offer.image_url !== meta.image)
    )
      return cancel('Oferta mudou depois do agendamento; será reavaliada');
    try {
      couponPrice(offer.price_cents, offer.coupon, JSON.parse(offer.coupon_rules || 'null'));
    } catch {
      return cancel('Cupom expirado ou inválido');
    }
    const capture = this.store.evidenceFor(offer);
    if (
      capture &&
      capture.price_cents <= job.approved_price_cents &&
      capture.price_condition === meta.priceCondition
    ) {
      Object.assign(job, this.store.updateCapturePrice(offer.id, capture));
    }
    const current = this.store.getOffer(job.offer_id);
    if (
      current.price_cents > job.approved_price_cents ||
      (capture && capture.price_cents > job.approved_price_cents)
    )
      return cancel('Preço aumentou depois do agendamento; será reavaliado');
    if (capture && capture.price_condition !== meta.priceCondition)
      return cancel('Condição de pagamento mudou; será reavaliada');
    const ready = this.ready(current, job.delivery_destination);
    if (!ready.allowed) return ready;
    return publicationWindow(
      this.store.sentDeliveries(job.delivery_destination),
      this.now(),
      group || {},
    );
  }
}
