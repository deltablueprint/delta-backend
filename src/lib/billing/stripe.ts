import Stripe from 'stripe';

/** Wat de backend van Stripe nodig heeft; in tests vervangen door een nep-implementatie. */
export interface StripeGateway {
  createCheckoutSession(input: CheckoutInput): Promise<{ id: string; url: string | null; clientSecret: string | null }>;
  /**
   * Na het eerste jaar loopt een abonnement per maand door (maandelijks opzegbaar). Zet daarvoor een schema
   * op het abonnement: eerst de huidige termijnen tot een jaar na de start, daarna maandelijks. Doet niets als
   * er al een schema is.
   */
  monthlyAfterFirstYear(subscriptionId: string, monthlyAmountInclVat: number): Promise<void>;
  /** Controleert de handtekening en geeft het event terug, of null als ze niet klopt. */
  parseWebhook(rawBody: string, signature: string | undefined): Stripe.Event | null;
}

export type CheckoutInput = {
  mode: 'payment' | 'subscription';
  productName: string;
  description?: string | null;
  /** Wat de klant betaalt per keer, incl. btw. */
  unitAmountInclVat: number;
  interval?: 'month' | 'year' | null;
  /** Elke hoeveel intervallen er betaald wordt (3 maanden is per kwartaal). */
  intervalCount?: number;
  /** Alleen betaalmethodes die automatische incasso toestaan (iDEAL/Bancontact zetten een SEPA-machtiging op). */
  directDebit?: boolean;
  /** Betaalformulier in de eigen pagina; successUrl is dan de terugkeer-url. */
  embedded?: boolean;
  stripePriceId?: string | null;
  customerId?: string | null;
  customerEmail: string;
  successUrl: string;
  cancelUrl: string;
  metadata: Record<string, string>;
};

/** Stripe vult {CHECKOUT_SESSION_ID} in de terugkeer-url in. */
const withSessionId = (url: string) => url + (url.includes('?') ? '&' : '?') + 'session_id={CHECKOUT_SESSION_ID}';

export class RealStripeGateway implements StripeGateway {
  private stripe: Stripe;
  constructor(secretKey: string, private webhookSecret: string) {
    this.stripe = new Stripe(secretKey);
  }

  async createCheckoutSession(i: CheckoutInput) {
    const lineItem: Stripe.Checkout.SessionCreateParams.LineItem = i.stripePriceId
      ? { price: i.stripePriceId, quantity: 1 }
      : {
          quantity: 1,
          price_data: {
            currency: 'eur',
            unit_amount: i.unitAmountInclVat,
            product_data: { name: i.productName, ...(i.description ? { description: i.description } : {}) },
            ...(i.mode === 'subscription' && i.interval ? { recurring: { interval: i.interval, interval_count: i.intervalCount ?? 1 } } : {}),
          },
        };
    const pages: Partial<Stripe.Checkout.SessionCreateParams> = i.embedded
      ? { ui_mode: 'embedded', return_url: withSessionId(i.successUrl) }
      : { success_url: i.successUrl, cancel_url: i.cancelUrl };
    const session = await this.stripe.checkout.sessions.create({
      mode: i.mode,
      line_items: [lineItem],
      ...pages,
      ...(i.directDebit ? { payment_method_types: ['ideal', 'bancontact', 'sepa_debit'] } : {}),
      locale: 'nl',
      client_reference_id: i.metadata.user_id,
      metadata: i.metadata,
      ...(i.customerId ? { customer: i.customerId } : { customer_email: i.customerEmail }),
      ...(i.mode === 'payment' && !i.customerId ? { customer_creation: 'always' as const } : {}),
      ...(i.mode === 'subscription' ? { subscription_data: { metadata: i.metadata } } : {}),
      billing_address_collection: 'required',
    });
    return { id: session.id, url: session.url ?? null, clientSecret: session.client_secret ?? null };
  }

  async monthlyAfterFirstYear(subscriptionId: string, monthlyAmountInclVat: number) {
    const sub = await this.stripe.subscriptions.retrieve(subscriptionId);
    if (sub.schedule) return;
    const item = sub.items.data[0];
    if (!item) return;
    const productId = typeof item.price.product === 'string' ? item.price.product : item.price.product.id;
    const schedule = await this.stripe.subscriptionSchedules.create({ from_subscription: subscriptionId });
    const start = schedule.phases[0]?.start_date ?? sub.start_date;
    const yearLater = new Date(start * 1000);
    yearLater.setUTCFullYear(yearLater.getUTCFullYear() + 1);
    await this.stripe.subscriptionSchedules.update(schedule.id, {
      end_behavior: 'release',
      phases: [
        { start_date: start, end_date: Math.floor(yearLater.getTime() / 1000), items: [{ price: item.price.id, quantity: 1 }], metadata: sub.metadata },
        {
          items: [{ quantity: 1, price_data: { currency: 'eur', product: productId, unit_amount: monthlyAmountInclVat, recurring: { interval: 'month' } } }],
          duration: { interval: 'month', interval_count: 1 },
          metadata: { ...sub.metadata, payment_plan: 'month' },
        },
      ],
    });
  }

  parseWebhook(rawBody: string, signature: string | undefined) {
    if (!signature) return null;
    try {
      return this.stripe.webhooks.constructEvent(rawBody, signature, this.webhookSecret);
    } catch {
      return null;
    }
  }
}

/** Stripe zonder netwerk, voor tests: onthoudt de sessies en controleert handtekeningen met het geheim. */
export class FakeStripeGateway implements StripeGateway {
  sessions: CheckoutInput[] = [];
  schedules: { subscriptionId: string; monthlyAmountInclVat: number }[] = [];
  private real = new Stripe('sk_test_fake');
  constructor(readonly webhookSecret = 'whsec_test') {}

  async createCheckoutSession(i: CheckoutInput) {
    this.sessions.push(i);
    const id = `cs_test_${this.sessions.length}`;
    return i.embedded ? { id, url: null, clientSecret: `${id}_secret` } : { id, url: `https://checkout.stripe.test/${id}`, clientSecret: null };
  }

  async monthlyAfterFirstYear(subscriptionId: string, monthlyAmountInclVat: number) {
    if (!this.schedules.some((s) => s.subscriptionId === subscriptionId)) this.schedules.push({ subscriptionId, monthlyAmountInclVat });
  }

  parseWebhook(rawBody: string, signature: string | undefined) {
    if (!signature) return null;
    try {
      return this.real.webhooks.constructEvent(rawBody, signature, this.webhookSecret);
    } catch {
      return null;
    }
  }

  /** Header zoals Stripe hem zou sturen. */
  sign(payload: string) {
    return this.real.webhooks.generateTestHeaderString({ payload, secret: this.webhookSecret });
  }
}
