import Stripe from 'stripe';

/** Wat de backend van Stripe nodig heeft; in tests vervangen door een nep-implementatie. */
export interface StripeGateway {
  createCheckoutSession(input: CheckoutInput): Promise<{ id: string; url: string }>;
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
  stripePriceId?: string | null;
  customerId?: string | null;
  customerEmail: string;
  successUrl: string;
  cancelUrl: string;
  metadata: Record<string, string>;
};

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
            ...(i.mode === 'subscription' && i.interval ? { recurring: { interval: i.interval } } : {}),
          },
        };
    const session = await this.stripe.checkout.sessions.create({
      mode: i.mode,
      line_items: [lineItem],
      success_url: i.successUrl,
      cancel_url: i.cancelUrl,
      locale: 'nl',
      client_reference_id: i.metadata.user_id,
      metadata: i.metadata,
      ...(i.customerId ? { customer: i.customerId } : { customer_email: i.customerEmail }),
      ...(i.mode === 'payment' && !i.customerId ? { customer_creation: 'always' as const } : {}),
      ...(i.mode === 'subscription' ? { subscription_data: { metadata: i.metadata } } : {}),
      billing_address_collection: 'required',
    });
    return { id: session.id, url: session.url ?? '' };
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
  private real = new Stripe('sk_test_fake');
  constructor(readonly webhookSecret = 'whsec_test') {}

  async createCheckoutSession(i: CheckoutInput) {
    this.sessions.push(i);
    const id = `cs_test_${this.sessions.length}`;
    return { id, url: `https://checkout.stripe.test/${id}` };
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
