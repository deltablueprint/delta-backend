import type { FastifyPluginAsync } from 'fastify';
import type Stripe from 'stripe';
import type { components } from '../generated/api.js';
import { prisma } from '../db.js';
import { authenticate } from '../lib/auth.js';
import { problem } from '../lib/problem.js';
import { validateBody, validationProblem } from '../lib/validation.js';
import type { PaymentPlan } from '@prisma/client';
import { allowsInstallments, grantProduct, inclVat, installmentAmount, splitVat, syncOrderToJortt } from '../lib/billing/orders.js';
import { productInclude, toProduct } from './admin-sales.js';

type S = components['schemas'];

const DAY = 86_400_000;

const PLANS: PaymentPlan[] = ['year', 'quarter', 'month'];
const planOf = (v: string | undefined): PaymentPlan | null => (PLANS.includes(v as PaymentPlan) ? (v as PaymentPlan) : null);

const waivedAt = (v: string | undefined) => {
  const d = v ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};

/** Producten bekijken en kopen. */
export const shopRoutes: FastifyPluginAsync = async (app) => {
  app.get('/products', async () => {
    const rows = await prisma.product.findMany({ where: { is_active: true }, include: productInclude, orderBy: [{ price_cents: 'asc' }, { name: 'asc' }] });
    return { data: (await Promise.all(rows.map(toProduct))).map(({ stripe_price_id: _hidden, ...p }) => p) };
  });

  app.post<{ Body: S['CheckoutSessionRequest'] }>(
    '/checkout/sessions',
    { preHandler: [authenticate, validateBody('createCheckoutSession')] },
    async (request, reply) => {
      const product = await prisma.product.findFirst({ where: { id: request.body.product_id, is_active: true } });
      if (!product) return problem(reply, 404, 'Product niet gevonden.');
      if (product.type === 'free') return validationProblem(reply, [{ field: 'product_id', message: 'Een gratis product hoef je niet af te rekenen.' }]);
      if (request.body.waive_withdrawal !== true)
        return validationProblem(reply, [{ field: 'waive_withdrawal', message: 'Bevestig dat je directe toegang wilt en daarmee afziet van je bedenktijd.' }]);
      const plan: PaymentPlan = request.body.payment_plan ?? 'year';
      const installments = allowsInstallments(product);
      if (plan !== 'year' && !installments)
        return validationProblem(reply, [{ field: 'payment_plan', message: 'Dit product kun je alleen in 1x betalen.' }]);
      if (!app.stripe) return problem(reply, 503, 'Betalen is nog niet ingesteld.');
      const user = await prisma.user.findUniqueOrThrow({ where: { id: request.currentUser.id } });
      const metadata: Record<string, string> = { user_id: user.id, product_id: product.id, withdrawal_waived_at: new Date().toISOString() };
      if (installments) metadata.payment_plan = plan;
      const session = await app.stripe.createCheckoutSession({
        mode: product.type === 'subscription' ? 'subscription' : 'payment',
        productName: product.name,
        description: product.description,
        unitAmountInclVat: installments ? installmentAmount(product, plan) : inclVat(product.price_cents, product.vat_percent),
        interval: plan === 'year' ? product.billing_interval : 'month',
        intervalCount: plan === 'quarter' ? 3 : 1,
        directDebit: plan !== 'year',
        embedded: request.body.embedded === true,
        // Een vaste Stripe-prijs geldt alleen voor betalen in 1x.
        stripePriceId: plan === 'year' ? product.stripe_price_id : null,
        customerId: user.stripe_customer_id,
        customerEmail: user.email,
        successUrl: request.body.success_url,
        cancelUrl: request.body.cancel_url,
        metadata,
      });
      return reply.code(201).send({ session_id: session.id, checkout_url: session.url, client_secret: session.clientSecret });
    },
  );
};

/**
 * Webhook van Stripe. Verwerkt:
 * - checkout.session.completed (eenmalige aankoop): bestelling + toegang (access_days) + Jortt.
 * - invoice.paid (abonnement, ook de eerste betaling): bestelling + toegang tot het einde van de periode + Jortt.
 * Elk event mag meermaals komen: bestellingen zijn uniek per Stripe-sessie of -factuur.
 */
export const stripeWebhookRoutes: FastifyPluginAsync = async (app) => {
  app.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 512 * 1024 }, (_req, body, done) => done(null, body));

  app.post<{ Body: string }>('/webhooks/stripe', async (request, reply) => {
    if (!app.stripe) return problem(reply, 503, 'Stripe is niet ingesteld.');
    const sig = request.headers['stripe-signature'];
    const event = app.stripe.parseWebhook(typeof request.body === 'string' ? request.body : '', Array.isArray(sig) ? sig[0] : sig);
    if (!event) return problem(reply, 400, 'Ongeldige handtekening.');

    let orderId: string | null = null;
    if (event.type === 'checkout.session.completed') {
      const s = event.data.object as Stripe.Checkout.Session;
      orderId = await onCheckoutCompleted(s);
      await scheduleMonthlyRenewal(s);
    }
    else if (event.type === 'invoice.paid') orderId = await onInvoicePaid(event.data.object as Stripe.Invoice);
    else request.log.debug({ type: event.type }, 'stripe-event genegeerd');

    if (orderId) await syncOrderToJortt(app.jortt, orderId, request.log);
    return reply.code(204).send();
  });

  async function rememberCustomer(userId: string, customer: unknown) {
    const id = typeof customer === 'string' ? customer : (customer as { id?: string } | null)?.id;
    if (!id) return;
    await prisma.user.updateMany({ where: { id: userId, stripe_customer_id: null }, data: { stripe_customer_id: id } });
  }

  /** Bij betalen in 1x of per kwartaal: na het eerste jaar maandelijks verder (per maand loopt al maandelijks). */
  async function scheduleMonthlyRenewal(s: Stripe.Checkout.Session) {
    const plan = planOf(s.metadata?.payment_plan);
    const subId = typeof s.subscription === 'string' ? s.subscription : s.subscription?.id;
    if (s.mode !== 'subscription' || !subId || (plan !== 'year' && plan !== 'quarter') || !s.metadata?.product_id) return;
    const product = await prisma.product.findUnique({ where: { id: s.metadata.product_id } });
    if (!product) return;
    try {
      await app.stripe!.monthlyAfterFirstYear(subId, installmentAmount(product, 'month'));
    } catch (err) {
      app.log.error({ err, subscription: subId }, 'maandelijkse verlenging na jaar 1 instellen mislukt');
    }
  }

  async function onCheckoutCompleted(s: Stripe.Checkout.Session): Promise<string | null> {
    const userId = s.metadata?.user_id, productId = s.metadata?.product_id;
    if (!userId || !productId) return null;
    await rememberCustomer(userId, s.customer);
    if (s.mode !== 'payment' || s.payment_status !== 'paid') return null; // abonnementen lopen via invoice.paid
    if (await prisma.order.findUnique({ where: { stripe_checkout_session_id: s.id }, select: { id: true } })) return null;
    const product = await prisma.product.findUnique({ where: { id: productId }, include: { grants: true } });
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!product || !user) return null;
    const paidAt = new Date((s.created ?? Date.now() / 1000) * 1000);
    const periodEnd = product.access_days ? new Date(paidAt.getTime() + product.access_days * DAY) : null;
    const total = s.amount_total ?? inclVat(product.price_cents, product.vat_percent);
    const { excl, vat } = splitVat(total, product.vat_percent);
    const order = await prisma.$transaction(async (tx) => {
      const o = await tx.order.create({
        data: {
          user_id: userId, product_id: product.id, product_name: product.name,
          amount_excl_vat_cents: excl, vat_cents: vat, amount_incl_vat_cents: total, vat_percent: product.vat_percent,
          paid_at: paidAt, period_end: periodEnd, stripe_checkout_session_id: s.id,
          withdrawal_waived_at: waivedAt(s.metadata?.withdrawal_waived_at),
        },
      });
      await grantProduct(tx, userId, product, 'order', o.id, periodEnd);
      return o;
    });
    return order.id;
  }

  async function onInvoicePaid(inv: Stripe.Invoice): Promise<string | null> {
    // Oudere en nieuwere API-versies zetten het abonnement op een andere plek.
    const legacy = inv as unknown as { subscription?: string | { id: string } | null; subscription_details?: { metadata?: Record<string, string> } };
    const parent = (inv as unknown as { parent?: { subscription_details?: { subscription?: string | { id: string }; metadata?: Record<string, string> } } }).parent;
    const subRef = parent?.subscription_details?.subscription ?? legacy.subscription;
    const subscriptionId = typeof subRef === 'string' ? subRef : subRef?.id;
    const meta = parent?.subscription_details?.metadata ?? legacy.subscription_details?.metadata ?? {};
    const userId = meta.user_id, productId = meta.product_id;
    if (!subscriptionId || !userId || !productId || !inv.id) return null;
    if (await prisma.order.findUnique({ where: { stripe_invoice_id: inv.id }, select: { id: true } })) return null;
    const product = await prisma.product.findUnique({ where: { id: productId }, include: { grants: true } });
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!product || !user) return null;
    await rememberCustomer(userId, inv.customer);
    const periodEndSec = inv.lines?.data?.[0]?.period?.end ?? inv.period_end;
    const periodEnd = periodEndSec ? new Date(periodEndSec * 1000) : null;
    const paidAtSec = (inv as unknown as { status_transitions?: { paid_at?: number | null } }).status_transitions?.paid_at ?? inv.created;
    const total = inv.amount_paid ?? inclVat(product.price_cents, product.vat_percent);
    const { excl, vat } = splitVat(total, product.vat_percent);
    const order = await prisma.$transaction(async (tx) => {
      const o = await tx.order.create({
        data: {
          user_id: userId, product_id: product.id, product_name: product.name,
          amount_excl_vat_cents: excl, vat_cents: vat, amount_incl_vat_cents: total, vat_percent: product.vat_percent,
          paid_at: new Date(paidAtSec * 1000), period_end: periodEnd, stripe_invoice_id: inv.id, stripe_subscription_id: subscriptionId,
          withdrawal_waived_at: waivedAt(meta.withdrawal_waived_at), payment_plan: planOf(meta.payment_plan),
        },
      });
      // Een paar dagen speling zodat een late verlenging de toegang niet onderbreekt.
      await grantProduct(tx, userId, product, 'subscription', subscriptionId, periodEnd ? new Date(periodEnd.getTime() + 3 * DAY) : null);
      return o;
    });
    return order.id;
  }
};
