/**
 * Facturen naar Jortt (boekhouding). Per betaling maakt de backend een factuur aan die al betaald is
 * (payment_method already_paid) en verstuurt ze; de klant wordt bij de eerste factuur aangemaakt.
 * Documentatie: https://developer.jortt.nl
 */

export type JorttInvoiceInput = {
  customer: { id?: string | null; name: string; email: string };
  invoiceDate: string; // YYYY-MM-DD
  description: string;
  amountExclVatCents: number;
  vatPercent: number;
  reference: string;
};

export interface JorttClient {
  /** Geeft het Jortt-id van de klant en van de factuur terug. */
  createPaidInvoice(input: JorttInvoiceInput): Promise<{ customerId: string; invoiceId: string }>;
}

export type JorttConfig = {
  clientId: string;
  clientSecret: string;
  organizationId?: string;
  tradenameId?: string;
  /** email: Jortt mailt de factuur naar de klant. self: alleen boeken. */
  sendMethod: 'email' | 'self';
  apiUrl?: string;
  tokenUrl?: string;
};

const euro = (cents: number) => (cents / 100).toFixed(2);

export class RealJorttClient implements JorttClient {
  private token: { value: string; until: number } | null = null;
  constructor(private cfg: JorttConfig, private fetchImpl: typeof fetch = fetch) {}

  private async accessToken() {
    if (this.token && this.token.until > Date.now() + 30_000) return this.token.value;
    const res = await this.fetchImpl(this.cfg.tokenUrl ?? 'https://app.jortt.nl/oauth-provider/oauth/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${Buffer.from(`${this.cfg.clientId}:${this.cfg.clientSecret}`).toString('base64')}`,
      },
      body: new URLSearchParams({ grant_type: 'client_credentials', scope: 'invoices:read invoices:write customers:read customers:write' }),
    });
    if (!res.ok) throw new Error(`Jortt-token geweigerd (${res.status}): ${(await res.text()).slice(0, 300)}`);
    const j = (await res.json()) as { access_token: string; expires_in?: number };
    this.token = { value: j.access_token, until: Date.now() + (j.expires_in ?? 3600) * 1000 };
    return j.access_token;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.cfg.apiUrl ?? 'https://api.jortt.nl'}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${await this.accessToken()}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(this.cfg.organizationId ? { 'Organization-Id': this.cfg.organizationId } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Jortt ${method} ${path} gaf ${res.status}: ${text.slice(0, 400)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }

  async createPaidInvoice(i: JorttInvoiceInput) {
    const idOf = (r: { id?: string; data?: { id?: string } }) => r.data?.id ?? r.id ?? '';
    let customerId = i.customer.id ?? '';
    if (!customerId) {
      const c = await this.call<{ id?: string; data?: { id?: string } }>('POST', '/v5/customers', {
        customer_name: i.customer.name,
        is_private: true,
        email: i.customer.email,
        ...(this.cfg.tradenameId ? { tradename_id: this.cfg.tradenameId } : {}),
      });
      customerId = idOf(c);
      if (!customerId) throw new Error('Jortt gaf geen klant-id terug.');
    }
    const inv = await this.call<{ id?: string; data?: { id?: string } }>('POST', '/v5/invoices', {
      customer_id: customerId,
      invoice_date: i.invoiceDate,
      payment_method: 'already_paid',
      reference: i.reference,
      ...(this.cfg.tradenameId ? { tradename_id: this.cfg.tradenameId } : {}),
      line_items: [
        {
          description: i.description,
          quantity: '1',
          amount: { value: euro(i.amountExclVatCents), currency: 'EUR' },
          vat: { value: (i.vatPercent / 100).toFixed(2) },
        },
      ],
    });
    const invoiceId = idOf(inv);
    if (!invoiceId) throw new Error('Jortt gaf geen factuur-id terug.');
    await this.call('POST', `/v5/invoices/${invoiceId}/send`, { send_method: this.cfg.sendMethod });
    return { customerId, invoiceId };
  }
}

/** Jortt in het geheugen, voor tests. */
export class FakeJorttClient implements JorttClient {
  invoices: (JorttInvoiceInput & { id: string })[] = [];
  customers = 0;
  failNext: string | null = null;
  async createPaidInvoice(i: JorttInvoiceInput) {
    if (this.failNext) {
      const msg = this.failNext;
      this.failNext = null;
      throw new Error(msg);
    }
    const customerId = i.customer.id ?? `jortt-klant-${++this.customers}`;
    const id = `00000000-0000-4000-8000-${String(this.invoices.length + 1).padStart(12, '0')}`;
    this.invoices.push({ ...i, id, customer: { ...i.customer, id: customerId } });
    return { customerId, invoiceId: id };
  }
}
