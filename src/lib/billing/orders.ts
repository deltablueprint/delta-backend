import type { EnrollmentSource, EnrollmentTargetType, Order, PaymentPlan, Prisma, Product, ProductGrant } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import { prisma } from '../../db.js';
import type { JorttClient } from './jortt.js';

type Tx = Prisma.TransactionClient;
type ProductWithGrants = Product & { grants: ProductGrant[] };

export const inclVat = (exclCents: number, vatPercent: number) => Math.round((exclCents * (100 + vatPercent)) / 100);

export const PLAN_INSTALLMENTS: Record<PaymentPlan, 1 | 4 | 12> = { year: 1, quarter: 4, month: 12 };

/** Kan dit product per kwartaal of per maand betaald worden? Alleen een jaarabonnement. */
export const allowsInstallments = (p: Pick<Product, 'type' | 'billing_interval' | 'installments_allowed'>) =>
  p.installments_allowed && p.type === 'subscription' && p.billing_interval === 'year';

/** Bedrag per termijn (incl. btw): de jaarprijs gedeeld door het aantal termijnen, afgerond op centen. */
export function installmentAmount(p: Pick<Product, 'price_cents' | 'vat_percent'>, plan: PaymentPlan) {
  return Math.round(inclVat(p.price_cents, p.vat_percent) / PLAN_INSTALLMENTS[plan]);
}

/** De betaalkeuzes van een product, voor het contract. */
export function paymentPlans(p: Pick<Product, 'type' | 'billing_interval' | 'installments_allowed' | 'price_cents' | 'vat_percent'>) {
  if (!allowsInstallments(p)) return [];
  return (['year', 'quarter', 'month'] as const).map((plan) => {
    const amount = installmentAmount(p, plan);
    return { plan, installments: PLAN_INSTALLMENTS[plan], amount_incl_vat_cents: amount, total_incl_vat_cents: amount * PLAN_INSTALLMENTS[plan], direct_debit: plan !== 'year' };
  });
}

/** Splitst een betaald bedrag incl. btw in excl. en btw. */
export function splitVat(inclCents: number, vatPercent: number) {
  const excl = Math.round((inclCents * 100) / (100 + vatPercent));
  return { excl, vat: inclCents - excl };
}

/** Waar een product toegang toe geeft, als enrollment-doelen. all_access wordt alle cursussen en trajecten. */
async function targetsFor(tx: Tx, grants: ProductGrant[]): Promise<{ type: EnrollmentTargetType; id: string }[]> {
  const out: { type: EnrollmentTargetType; id: string }[] = [];
  for (const g of grants) {
    if (g.grant_type === 'course' && g.grant_id) out.push({ type: 'course', id: g.grant_id });
    else if (g.grant_type === 'program' && g.grant_id) out.push({ type: 'program', id: g.grant_id });
    else if (g.grant_type === 'tool' && g.grant_id) out.push({ type: 'software', id: g.grant_id });
    else if (g.grant_type === 'all_access') {
      const [courses, programs] = await Promise.all([
        tx.course.findMany({ where: { status: 'published' }, select: { id: true } }),
        tx.learningProgram.findMany({ select: { id: true } }),
      ]);
      out.push(...courses.map((c) => ({ type: 'course' as const, id: c.id })), ...programs.map((p) => ({ type: 'program' as const, id: p.id })));
    }
  }
  const seen = new Set<string>();
  return out.filter((t) => (seen.has(t.type + t.id) ? false : (seen.add(t.type + t.id), true)));
}

/**
 * Geeft de gebruiker toegang tot alles wat het product ontsluit. Bij een abonnement wordt een bestaande
 * inschrijving van hetzelfde abonnement verlengd in plaats van een nieuwe te maken.
 */
export async function grantProduct(
  tx: Tx,
  userId: string,
  product: ProductWithGrants,
  source: EnrollmentSource,
  sourceId: string,
  expiresAt: Date | null,
) {
  for (const t of await targetsFor(tx, product.grants)) {
    const existing =
      source === 'subscription'
        ? await tx.enrollment.findFirst({ where: { user_id: userId, target_type: t.type, target_id: t.id, source, source_id: sourceId } })
        : null;
    if (existing) {
      await tx.enrollment.update({ where: { id: existing.id }, data: { status: 'active', expires_at: expiresAt } });
    } else {
      await tx.enrollment.create({ data: { user_id: userId, target_type: t.type, target_id: t.id, source, source_id: sourceId, expires_at: expiresAt } });
    }
  }
}

/** Zet de factuur van een bestelling in Jortt. Fouten worden bewaard op de bestelling, niet gegooid. */
export async function syncOrderToJortt(jortt: JorttClient | null, orderId: string, log?: FastifyBaseLogger): Promise<Order> {
  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { user: true } });
  if (order.jortt_status === 'synced') return order;
  if (!jortt || order.amount_incl_vat_cents === 0) {
    return prisma.order.update({ where: { id: order.id }, data: { jortt_status: 'skipped', jortt_error: jortt ? null : 'Jortt is niet ingesteld.' } });
  }
  try {
    const r = await jortt.createPaidInvoice({
      customer: { id: order.user.jortt_customer_id, name: `${order.user.first_name} ${order.user.last_name}`.trim(), email: order.user.email },
      invoiceDate: order.paid_at.toISOString().slice(0, 10),
      description: order.period_end
        ? `${order.product_name} (toegang tot ${order.period_end.toLocaleDateString('nl-NL', { day: 'numeric', month: 'long', year: 'numeric' })})`
        : order.product_name,
      amountExclVatCents: order.amount_excl_vat_cents,
      vatPercent: order.vat_percent,
      reference: order.stripe_invoice_id ?? order.stripe_checkout_session_id ?? order.id,
    });
    if (r.customerId !== order.user.jortt_customer_id) await prisma.user.update({ where: { id: order.user_id }, data: { jortt_customer_id: r.customerId } });
    return prisma.order.update({ where: { id: order.id }, data: { jortt_status: 'synced', jortt_invoice_id: r.invoiceId, jortt_error: null } });
  } catch (err) {
    log?.error({ err, order_id: order.id }, 'factuur naar Jortt mislukt');
    return prisma.order.update({ where: { id: order.id }, data: { jortt_status: 'failed', jortt_error: String((err as Error).message ?? err).slice(0, 1000) } });
  }
}

export function toOrder(o: Order & { user: { first_name: string; last_name: string; email: string } }) {
  return {
    id: o.id,
    user_id: o.user_id,
    user_name: `${o.user.first_name} ${o.user.last_name}`.trim(),
    user_email: o.user.email,
    product_id: o.product_id,
    product_name: o.product_name,
    status: o.status,
    amount_excl_vat_cents: o.amount_excl_vat_cents,
    vat_cents: o.vat_cents,
    amount_incl_vat_cents: o.amount_incl_vat_cents,
    currency: 'EUR' as const,
    paid_at: o.paid_at.toISOString(),
    period_end: o.period_end?.toISOString() ?? null,
    stripe_checkout_session_id: o.stripe_checkout_session_id,
    stripe_invoice_id: o.stripe_invoice_id,
    withdrawal_waived_at: o.withdrawal_waived_at?.toISOString() ?? null,
    payment_plan: o.payment_plan,
    jortt_status: o.jortt_status,
    jortt_invoice_id: o.jortt_invoice_id,
    jortt_error: o.jortt_error,
    created_at: o.created_at.toISOString(),
  };
}
