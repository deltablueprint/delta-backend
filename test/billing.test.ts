import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import { bearer, createCourse, createUser, expectContract, login, resetDb, setupApp } from './helpers.js';

let ctx: Awaited<ReturnType<typeof setupApp>>;
let admin: string;

beforeAll(async () => {
  ctx = await setupApp();
});
afterAll(async () => {
  await ctx.app.close();
});
beforeEach(async () => {
  await resetDb();
  ctx.stripe.sessions = [];
  ctx.jortt.invoices = [];
  const a = await createUser({ roles: ['admin'], email: 'admin@example.com' });
  admin = (await login(ctx.app, a.email)).access_token;
});

const waveTrade = () => prisma.software.findUniqueOrThrow({ where: { code: 'wave-trade' } });

async function product(body: Record<string, unknown>, grants: Record<string, unknown>[]) {
  const res = await ctx.app.inject({ method: 'POST', url: '/v1/admin/products', headers: bearer(admin), payload: body });
  const p = expectContract(res, 'adminCreateProduct', 201);
  const g = await ctx.app.inject({ method: 'PUT', url: `/v1/admin/products/${p.id}/grants`, headers: bearer(admin), payload: { grants } });
  return expectContract(g, 'adminReplaceProductGrants', 200);
}

function webhook(event: unknown) {
  const payload = JSON.stringify(event);
  return ctx.app.inject({ method: 'POST', url: '/v1/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': ctx.stripe.sign(payload) }, payload });
}

describe('producten', () => {
  it('maakt een product met btw, looptijd en wat het ontsluit', async () => {
    const { course } = await createCourse();
    const wt = await waveTrade();
    const p = await product(
      { name: 'Basis Optiebeleggen', type: 'one_time', price_cents: 125000, access_days: 365 },
      [{ grant_type: 'course', grant_id: course.id }, { grant_type: 'tool', grant_id: wt.id }],
    );
    expect(p).toMatchObject({ price_cents: 125000, vat_percent: 21, price_incl_vat_cents: 151250, access_days: 365 });
    expect(p.grants.map((g: { grant_title: string }) => g.grant_title).sort()).toEqual([course.title, 'Wave Trade software'].sort());

    const pub = await ctx.app.inject({ method: 'GET', url: '/v1/products' });
    const body = expectContract(pub, 'listProducts', 200);
    expect(body.data[0]).not.toHaveProperty('stripe_price_id');
  });

  it('weigert een abonnement zonder interval en een looptijd bij een abonnement', async () => {
    const r1 = await ctx.app.inject({ method: 'POST', url: '/v1/admin/products', headers: bearer(admin), payload: { name: 'X', type: 'subscription', price_cents: 100 } });
    expectContract(r1, 'adminCreateProduct', 422);
    const r2 = await ctx.app.inject({ method: 'POST', url: '/v1/admin/products', headers: bearer(admin), payload: { name: 'X', type: 'subscription', billing_interval: 'year', access_days: 30, price_cents: 100 } });
    expectContract(r2, 'adminCreateProduct', 422);
  });

  it('is alleen voor admin', async () => {
    const u = await createUser();
    const t = (await login(ctx.app, u.email)).access_token;
    const res = await ctx.app.inject({ method: 'GET', url: '/v1/admin/products', headers: bearer(t) });
    expect(res.statusCode).toBe(403);
  });

  it('lijst de software', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/v1/admin/software', headers: bearer(admin) });
    const body = expectContract(res, 'adminListSoftware', 200);
    expect(body.data.map((s: { code: string }) => s.code)).toContain('wave-trade');
  });
});

describe('kopen', () => {
  it('eenmalig: checkout, webhook, toegang voor een jaar en factuur in Jortt', async () => {
    const { course } = await createCourse({ status: 'published' });
    const p = await product({ name: 'Basis Optiebeleggen', type: 'one_time', price_cents: 125000, access_days: 365 }, [{ grant_type: 'course', grant_id: course.id }]);
    const u = await createUser({ email: 'koper@example.com' });
    const t = (await login(ctx.app, u.email)).access_token;

    const co = await ctx.app.inject({ method: 'POST', url: '/v1/checkout/sessions', headers: bearer(t), payload: { product_id: p.id, success_url: 'https://dashboard.deltablueprint.nl/bedankt', cancel_url: 'https://dashboard.deltablueprint.nl/aanbod', waive_withdrawal: true } });
    const s = expectContract(co, 'createCheckoutSession', 201);
    const meta = ctx.stripe.sessions[0].metadata;
    expect(meta.withdrawal_waived_at).toBeTruthy();
    expect(ctx.stripe.sessions[0]).toMatchObject({ mode: 'payment', unitAmountInclVat: 151250, customerEmail: 'koper@example.com' });

    const event = {
      id: 'evt_1', object: 'event', type: 'checkout.session.completed',
      data: { object: { id: s.session_id, object: 'checkout.session', mode: 'payment', payment_status: 'paid', amount_total: 151250, created: 1798000000, customer: 'cus_1', metadata: meta } },
    };
    expect((await webhook(event)).statusCode).toBe(204);
    expect((await webhook(event)).statusCode).toBe(204); // tweede keer: niets dubbel

    const enr = await prisma.enrollment.findMany({ where: { user_id: u.id } });
    expect(enr).toHaveLength(1);
    expect(enr[0]).toMatchObject({ target_id: course.id, source: 'order' });
    expect(Math.round((enr[0].expires_at!.getTime() - 1798000000 * 1000) / 86_400_000)).toBe(365);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: u.id } })).stripe_customer_id).toBe('cus_1');

    expect(ctx.jortt.invoices).toHaveLength(1);
    expect(ctx.jortt.invoices[0]).toMatchObject({ amountExclVatCents: 125000, vatPercent: 21 });

    const orders = await ctx.app.inject({ method: 'GET', url: '/v1/admin/orders', headers: bearer(admin) });
    const ob = expectContract(orders, 'adminListOrders', 200);
    expect(ob.data[0].withdrawal_waived_at).toBeTruthy();
    expect(ob.data[0]).toMatchObject({ amount_incl_vat_cents: 151250, vat_cents: 26250, jortt_status: 'synced', user_email: 'koper@example.com' });
  });

  it('abonnement: elke betaalde factuur verlengt de toegang tot software en cursussen', async () => {
    const { course } = await createCourse({ status: 'published' });
    const wt = await waveTrade();
    const p = await product({ name: 'Wave Trade', type: 'subscription', billing_interval: 'month', price_cents: 7500 }, [{ grant_type: 'tool', grant_id: wt.id }, { grant_type: 'course', grant_id: course.id }]);
    const u = await createUser();
    const inv = (id: string, end: number) => ({
      id: `evt_${id}`, object: 'event', type: 'invoice.paid',
      data: { object: { id, object: 'invoice', customer: 'cus_2', amount_paid: 9075, created: end - 2592000, period_end: end, lines: { data: [{ period: { end } }] },
        parent: { subscription_details: { subscription: 'sub_1', metadata: { user_id: u.id, product_id: p.id } } } } },
    });
    await webhook(inv('in_1', 1798000000));
    await webhook(inv('in_2', 1800600000));
    const enr = await prisma.enrollment.findMany({ where: { user_id: u.id }, orderBy: { target_type: 'asc' } });
    expect(enr.map((e) => e.target_type).sort()).toEqual(['course', 'software']);
    for (const e of enr) expect(e.expires_at!.getTime()).toBe((1800600000 + 3 * 86400) * 1000);
    expect(await prisma.order.count()).toBe(2);
    expect(ctx.jortt.invoices.map((i) => i.amountExclVatCents)).toEqual([7500, 7500]);
  });

  it('Jortt mislukt: bestelling op failed, opnieuw proberen lukt', async () => {
    const { course } = await createCourse({ status: 'published' });
    const p = await product({ name: 'ETF', type: 'one_time', price_cents: 36500 }, [{ grant_type: 'course', grant_id: course.id }]);
    const u = await createUser();
    ctx.jortt.failNext = 'Jortt plat';
    await webhook({ id: 'evt_x', object: 'event', type: 'checkout.session.completed', data: { object: { id: 'cs_x', mode: 'payment', payment_status: 'paid', amount_total: 44165, created: 1798000000, metadata: { user_id: u.id, product_id: p.id } } } });
    const o = await prisma.order.findFirstOrThrow();
    expect(o).toMatchObject({ jortt_status: 'failed', jortt_error: 'Jortt plat' });
    // de toegang is er wel
    expect(await prisma.enrollment.count({ where: { user_id: u.id } })).toBe(1);
    const res = await ctx.app.inject({ method: 'POST', url: `/v1/admin/orders/${o.id}/jortt`, headers: bearer(admin) });
    expect(expectContract(res, 'adminSyncOrderToJortt', 200)).toMatchObject({ jortt_status: 'synced' });
    const again = await ctx.app.inject({ method: 'POST', url: `/v1/admin/orders/${o.id}/jortt`, headers: bearer(admin) });
    expectContract(again, 'adminSyncOrderToJortt', 409);
  });

  it('checkout zonder afstand van bedenktijd geeft 422', async () => {
    const { course } = await createCourse({ status: 'published' });
    const p = await product({ name: 'X', type: 'one_time', price_cents: 1000 }, [{ grant_type: 'course', grant_id: course.id }]);
    const u = await createUser();
    const t = (await login(ctx.app, u.email)).access_token;
    const res = await ctx.app.inject({ method: 'POST', url: '/v1/checkout/sessions', headers: bearer(t), payload: { product_id: p.id, success_url: 'https://a.nl/x', cancel_url: 'https://a.nl/y' } });
    expectContract(res, 'createCheckoutSession', 422);
  });

  it('termijnen: kiezen per kwartaal of maand, met incasso, en na jaar 1 maandelijks verder', async () => {
    const { course } = await createCourse({ status: 'published' });
    const p = await product({ name: 'Basis Optiebeleggen', type: 'subscription', billing_interval: 'year', installments_allowed: true, price_cents: 125000 }, [{ grant_type: 'course', grant_id: course.id }]);
    expect(p.payment_plans).toEqual([
      { plan: 'year', installments: 1, amount_incl_vat_cents: 151250, total_incl_vat_cents: 151250, direct_debit: false },
      { plan: 'quarter', installments: 4, amount_incl_vat_cents: 37813, total_incl_vat_cents: 151252, direct_debit: true },
      { plan: 'month', installments: 12, amount_incl_vat_cents: 12604, total_incl_vat_cents: 151248, direct_debit: true },
    ]);
    const u = await createUser({ email: 'termijn@example.com' });
    const tok = (await login(ctx.app, u.email)).access_token;
    const buy = (plan: string) => ctx.app.inject({ method: 'POST', url: '/v1/checkout/sessions', headers: bearer(tok),
      payload: { product_id: p.id, success_url: 'https://x.nl/bedankt', cancel_url: 'https://x.nl/aanbod', waive_withdrawal: true, embedded: true, payment_plan: plan } });
    const res = expectContract(await buy('quarter'), 'createCheckoutSession', 201);
    expect(res.client_secret).toBeTruthy();
    expect(res.checkout_url).toBeNull();
    expect(ctx.stripe.sessions[0]).toMatchObject({ mode: 'subscription', unitAmountInclVat: 37813, interval: 'month', intervalCount: 3, directDebit: true, embedded: true });
    expect(ctx.stripe.sessions[0].metadata.payment_plan).toBe('quarter');
    await buy('month');
    expect(ctx.stripe.sessions[1]).toMatchObject({ unitAmountInclVat: 12604, interval: 'month', intervalCount: 1, directDebit: true });
    await buy('year');
    expect(ctx.stripe.sessions[2]).toMatchObject({ unitAmountInclVat: 151250, interval: 'year', directDebit: false });

    ctx.stripe.schedules = [];
    await webhook({ id: 'evt_c', object: 'event', type: 'checkout.session.completed',
      data: { object: { id: 'cs_q', object: 'checkout.session', mode: 'subscription', subscription: 'sub_q', customer: 'cus_q', payment_status: 'paid', metadata: { user_id: u.id, product_id: p.id, payment_plan: 'quarter' } } } });
    expect(ctx.stripe.schedules).toEqual([{ subscriptionId: 'sub_q', monthlyAmountInclVat: 12604 }]);

    await webhook({ id: 'evt_i', object: 'event', type: 'invoice.paid',
      data: { object: { id: 'in_q1', object: 'invoice', customer: 'cus_q', amount_paid: 37813, created: 1798000000, period_end: 1805776000, lines: { data: [{ period: { end: 1805776000 } }] },
        parent: { subscription_details: { subscription: 'sub_q', metadata: { user_id: u.id, product_id: p.id, payment_plan: 'quarter' } } } } } });
    const order = await prisma.order.findFirstOrThrow({ where: { stripe_invoice_id: 'in_q1' } });
    expect(order).toMatchObject({ payment_plan: 'quarter', amount_incl_vat_cents: 37813 });
    expect(await prisma.enrollment.count({ where: { user_id: u.id, target_id: course.id } })).toBe(1);
  });

  it('termijnen alleen bij een jaarabonnement dat het toestaat', async () => {
    const bad = await ctx.app.inject({ method: 'POST', url: '/v1/admin/products', headers: bearer(admin),
      payload: { name: 'X', type: 'subscription', billing_interval: 'month', installments_allowed: true, price_cents: 100 } });
    expect(bad.statusCode).toBe(422);
    const p = await product({ name: 'Jaar', type: 'subscription', billing_interval: 'year', price_cents: 10000 }, []);
    expect(p.payment_plans).toEqual([]);
    const u = await createUser({ email: 'j@example.com' });
    const tok = (await login(ctx.app, u.email)).access_token;
    const res = await ctx.app.inject({ method: 'POST', url: '/v1/checkout/sessions', headers: bearer(tok),
      payload: { product_id: p.id, success_url: 'https://x.nl/b', cancel_url: 'https://x.nl/a', waive_withdrawal: true, payment_plan: 'month' } });
    expect(res.statusCode).toBe(422);
  });

  it('weigert een webhook zonder geldige handtekening', async () => {
    const res = await ctx.app.inject({ method: 'POST', url: '/v1/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=nep' }, payload: '{}' });
    expect(res.statusCode).toBe(400);
  });

  it('admin geeft handmatig toegang tot Wave Trade', async () => {
    const u = await createUser();
    const wt = await waveTrade();
    const res = await ctx.app.inject({ method: 'POST', url: '/v1/admin/enrollments', headers: bearer(admin), payload: { user_id: u.id, target_type: 'software', target_id: wt.id } });
    expect(expectContract(res, 'adminCreateEnrollment', 201)).toMatchObject({ target_title: 'Wave Trade software' });
  });
});
