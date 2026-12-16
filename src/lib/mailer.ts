import type { FastifyBaseLogger } from 'fastify';
import { config } from '../config.js';

export type Mail = { to: string; subject: string; text: string };

export interface Mailer {
  send(mail: Mail): Promise<void>;
}

/**
 * Voorlopige mailer: schrijft de mail naar het log. Er is nog geen mailprovider gekozen;
 * vervang deze door een echte (Postmark, Brevo, SES, ...) via buildApp({ mailer }).
 */
export class LogMailer implements Mailer {
  constructor(private log: FastifyBaseLogger) {}
  async send(mail: Mail) {
    this.log.info({ mail: { from: config.mailFrom, ...mail } }, 'Mail (nog niet echt verstuurd)');
  }
}

/** Houdt mails bij in geheugen; voor tests. */
export class MemoryMailer implements Mailer {
  sent: Mail[] = [];
  async send(mail: Mail) {
    this.sent.push(mail);
  }
  last(to?: string) {
    return [...this.sent].reverse().find((m) => !to || m.to === to);
  }
}

export function passwordLink(token: string) {
  const url = new URL(config.passwordResetUrl);
  url.searchParams.set('token', token);
  return url.toString();
}
