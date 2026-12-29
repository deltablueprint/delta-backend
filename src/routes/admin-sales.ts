import type { FastifyPluginAsync } from 'fastify';
import type { GrantType, JorttStatus, Prisma, Product, ProductGrant } from '@prisma/client';
import type { components } from '../generated/api.js';
import { prisma } from '../db.js';
import { authenticate, requireRole } from '../lib/auth.js';
import { enumParam, pageMeta, parsePaging, uuidParam, uuidPathParams, type PageQuery } from '../lib/listing.js';
import { problem } from '../lib/problem.js';
import { validateBody, validationProblem, type FieldError } from '../lib/validation.js';
import { inclVat, paymentPlans, syncOrderToJortt, toOrder } from '../lib/billing/orders.js';

type S = components['schemas'];

export const productInclude = { grants: true } satisfies Prisma.ProductInclude;

async function grantTitles(grants: ProductGrant[]) {
  const ids = (t: GrantType) => grants.filter((g) => g.grant_type === t && g.grant_id).map((g) => g.grant_id!);
  const [courses, programs, software] = await Promise.all([
    prisma.course.findMany({ where: { id: { in: ids('course') } }, select: { id: true, title: true } }),
    prisma.learningProgram.findMany({ where: { id: { in: ids('program') } }, select: { id: true, title: true } }),
    prisma.software.findMany({ where: { id: { in: ids('tool') } }, select: { id: true, name: true } }),
  ]);
  return new Map<string, string>([...courses.map((c) => [c.id, c.title] as const), ...programs.map((p) => [p.id, p.title] as const), ...software.map((x) => [x.id, x.name] as const)]);
}

export async function toProduct(p: Product & { grants: ProductGrant[] }): Promise<S['Product']> {
  const titles = await grantTitles(p.grants);
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    type: p.type,
    price_cents: p.price_cents,
    vat_percent: p.vat_percent,
    price_incl_vat_cents: inclVat(p.price_cents, p.vat_percent),
    currency: 'EUR',
    billing_interval: p.billing_interval,
    access_days: p.access_days,
    installments_allowed: p.installments_allowed,
    payment_plans: paymentPlans(p),
    is_active: p.is_active,
    stripe_price_id: p.stripe_price_id,
    grants: p.grants.map((g) => ({
      id: g.id,
      grant_type: g.grant_type,
      grant_id: g.grant_id,
      grant_title: g.grant_type === 'all_access' ? 'Alle cursussen en trajecten' : (g.grant_id && titles.get(g.grant_id)) || null,
    })),
  };
}

/** Controleert de samenhang van type, interval en looptijd (de vorm komt uit het contract). */
function productErrors(p: { type: string; billing_interval: string | null; access_days: number | null; price_cents: number; installments_allowed?: boolean }): FieldError[] {
  const e: FieldError[] = [];
  if (p.installments_allowed && !(p.type === 'subscription' && p.billing_interval === 'year'))
    e.push({ field: 'installments_allowed', message: 'Termijnen kan alleen bij een jaarabonnement.' });
  if (p.type === 'subscription' && !p.billing_interval) e.push({ field: 'billing_interval', message: 'Kies month of year voor een abonnement.' });
  if (p.type !== 'subscription' && p.billing_interval) e.push({ field: 'billing_interval', message: 'Alleen een abonnement heeft een interval.' });
  if (p.type !== 'one_time' && p.access_days) e.push({ field: 'access_days', message: 'Alleen een eenmalige aankoop heeft een looptijd in dagen.' });
  if (p.type === 'free' && p.price_cents > 0) e.push({ field: 'price_cents', message: 'Een gratis product kost niets.' });
  if (p.type !== 'free' && p.price_cents === 0) e.push({ field: 'price_cents', message: 'Geef een prijs op, of kies type free.' });
  return e;
}

const JORTT: JorttStatus[] = ['pending', 'synced', 'failed', 'skipped'];

/** Producten, wat ze ontsluiten, softwarepakketten en bestellingen. Alleen voor admin. */
export const adminSalesRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);
  app.addHook('preHandler', requireRole('admin'));
  app.addHook('preHandler', uuidPathParams);

  app.get<{ Querystring: PageQuery & { q?: string; is_active?: string } }>('/admin/products', async (request, reply) => {
    const q = request.query;
    const errors: FieldError[] = [];
    const p = parsePaging(q, ['name', 'price_cents', 'created_at'] as const, 'price_cents', errors);
    const active = enumParam(q.is_active, ['true', 'false'] as const, 'is_active', errors);
    if (errors.length) return validationProblem(reply, errors);
    const where: Prisma.ProductWhereInput = {
      ...(active ? { is_active: active === 'true' } : {}),
      ...(q.q ? { name: { contains: q.q, mode: 'insensitive' } } : {}),
    };
    const [total, rows] = await prisma.$transaction([
      prisma.product.count({ where }),
      prisma.product.findMany({ where, include: productInclude, orderBy: [{ [p.sortField]: p.sortDir }, { id: 'asc' }], skip: p.skip, take: p.pageSize }),
    ]);
    return { data: await Promise.all(rows.map(toProduct)), meta: pageMeta(p.page, p.pageSize, total) };
  });

  app.post<{ Body: S['ProductInput'] }>('/admin/products', { preHandler: validateBody('adminCreateProduct') }, async (request, reply) => {
    const b = request.body;
    const errors: FieldError[] = [];
    if (!b.name?.trim()) errors.push({ field: 'name', message: 'Verplicht.' });
    if (!b.type) errors.push({ field: 'type', message: 'Verplicht.' });
    if (b.price_cents === undefined) errors.push({ field: 'price_cents', message: 'Verplicht.' });
    if (errors.length) return validationProblem(reply, errors);
    const data = {
      name: b.name!.trim(),
      description: b.description ?? null,
      type: b.type!,
      price_cents: b.price_cents!,
      vat_percent: b.vat_percent ?? 21,
      billing_interval: b.billing_interval ?? null,
      access_days: b.access_days ?? null,
      installments_allowed: b.installments_allowed ?? false,
      is_active: b.is_active ?? true,
      stripe_price_id: b.stripe_price_id ?? null,
    };
    const errs = productErrors(data);
    if (errs.length) return validationProblem(reply, errs);
    const row = await prisma.product.create({ data, include: productInclude });
    return reply.code(201).send(await toProduct(row));
  });

  app.get<{ Params: { id: string } }>('/admin/products/:id', async (request, reply) => {
    const row = await prisma.product.findUnique({ where: { id: request.params.id }, include: productInclude });
    if (!row) return problem(reply, 404, 'Product niet gevonden.');
    return toProduct(row);
  });

  app.patch<{ Params: { id: string }; Body: S['ProductInput'] }>(
    '/admin/products/:id',
    { preHandler: validateBody('adminUpdateProduct') },
    async (request, reply) => {
      const cur = await prisma.product.findUnique({ where: { id: request.params.id } });
      if (!cur) return problem(reply, 404, 'Product niet gevonden.');
      const b = request.body;
      if (b.name !== undefined && !b.name.trim()) return validationProblem(reply, [{ field: 'name', message: 'Mag niet leeg zijn.' }]);
      const next = {
        type: b.type ?? cur.type,
        billing_interval: b.billing_interval === undefined ? cur.billing_interval : b.billing_interval,
        access_days: b.access_days === undefined ? cur.access_days : b.access_days,
        price_cents: b.price_cents ?? cur.price_cents,
        installments_allowed: b.installments_allowed ?? cur.installments_allowed,
      };
      const errs = productErrors(next);
      if (errs.length) return validationProblem(reply, errs);
      const row = await prisma.product.update({
        where: { id: cur.id },
        data: {
          ...next,
          name: b.name?.trim(),
          description: b.description,
          vat_percent: b.vat_percent,
          is_active: b.is_active,
          stripe_price_id: b.stripe_price_id,
        },
        include: productInclude,
      });
      return toProduct(row);
    },
  );

  app.put<{ Params: { id: string }; Body: { grants: S['ProductGrantInput'][] } }>(
    '/admin/products/:id/grants',
    { preHandler: validateBody('adminReplaceProductGrants') },
    async (request, reply) => {
      const cur = await prisma.product.findUnique({ where: { id: request.params.id }, select: { id: true } });
      if (!cur) return problem(reply, 404, 'Product niet gevonden.');
      const grants = request.body.grants;
      const errors: FieldError[] = [];
      for (const [i, g] of grants.entries()) {
        const f = `grants.${i}.grant_id`;
        if (g.grant_type === 'all_access') {
          if (g.grant_id) errors.push({ field: f, message: 'all_access heeft geen grant_id.' });
          continue;
        }
        if (g.grant_type === 'collection') {
          errors.push({ field: `grants.${i}.grant_type`, message: 'collection wordt nog niet ondersteund.' });
          continue;
        }
        if (!g.grant_id) {
          errors.push({ field: f, message: 'Verplicht.' });
          continue;
        }
        const exists =
          g.grant_type === 'course'
            ? await prisma.course.findUnique({ where: { id: g.grant_id }, select: { id: true } })
            : g.grant_type === 'program'
              ? await prisma.learningProgram.findUnique({ where: { id: g.grant_id }, select: { id: true } })
              : await prisma.software.findUnique({ where: { id: g.grant_id }, select: { id: true } });
        if (!exists) errors.push({ field: f, message: 'Bestaat niet.' });
      }
      if (errors.length) return validationProblem(reply, errors);
      const row = await prisma.$transaction(async (tx) => {
        await tx.productGrant.deleteMany({ where: { product_id: cur.id } });
        await tx.productGrant.createMany({ data: grants.map((g) => ({ product_id: cur.id, grant_type: g.grant_type, grant_id: g.grant_id ?? null })) });
        return tx.product.findUniqueOrThrow({ where: { id: cur.id }, include: productInclude });
      });
      return toProduct(row);
    },
  );

  app.get('/admin/software', async () => {
    const rows = await prisma.software.findMany({ orderBy: { name: 'asc' } });
    return { data: rows.map((s) => ({ id: s.id, code: s.code, name: s.name, url: s.url })) };
  });

  app.get<{ Querystring: PageQuery & { user_id?: string; product_id?: string; jortt_status?: string } }>('/admin/orders', async (request, reply) => {
    const q = request.query;
    const errors: FieldError[] = [];
    const p = parsePaging(q, ['paid_at', 'amount_incl_vat_cents', 'created_at'] as const, '-paid_at', errors);
    const userId = uuidParam(q.user_id, 'user_id', errors);
    const productId = uuidParam(q.product_id, 'product_id', errors);
    const jortt = enumParam(q.jortt_status, JORTT, 'jortt_status', errors);
    if (errors.length) return validationProblem(reply, errors);
    const where: Prisma.OrderWhereInput = {
      ...(userId ? { user_id: userId } : {}),
      ...(productId ? { product_id: productId } : {}),
      ...(jortt ? { jortt_status: jortt } : {}),
    };
    const [total, rows] = await prisma.$transaction([
      prisma.order.count({ where }),
      prisma.order.findMany({ where, include: { user: true }, orderBy: [{ [p.sortField]: p.sortDir }, { id: 'asc' }], skip: p.skip, take: p.pageSize }),
    ]);
    return { data: rows.map(toOrder), meta: pageMeta(p.page, p.pageSize, total) };
  });

  app.post<{ Params: { id: string } }>('/admin/orders/:id/jortt', async (request, reply) => {
    const order = await prisma.order.findUnique({ where: { id: request.params.id }, select: { id: true, jortt_status: true } });
    if (!order) return problem(reply, 404, 'Bestelling niet gevonden.');
    if (order.jortt_status === 'synced') return problem(reply, 409, 'Deze factuur staat al in Jortt.');
    if (!app.jortt) return problem(reply, 503, 'Jortt is niet ingesteld.');
    await prisma.order.update({ where: { id: order.id }, data: { jortt_status: 'pending' } });
    await syncOrderToJortt(app.jortt, order.id, request.log);
    return toOrder(await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: { user: true } }));
  });
};
