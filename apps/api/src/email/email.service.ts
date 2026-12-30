import { Injectable, Logger } from '@nestjs/common';
import nodemailer, { Transporter } from 'nodemailer';
import { appUrl } from '../common/public-urls';

export interface SendEmailParams {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
}

/** Names and titles are typed by users. In a message they must stay text. */
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private readonly transport: Transporter | null;
  private readonly from: string;
  readonly enabled: boolean;

  constructor() {
    this.from = process.env.MAIL_FROM ?? 'noreply@arteuction.com';

    const host = process.env.MAIL_HOST;
    const port = parseInt(process.env.MAIL_PORT ?? '587', 10);
    const user = process.env.MAIL_USERNAME;
    const pass = process.env.MAIL_PASSWORD;

    this.enabled = !!(host && user && pass);

    if (this.enabled) {
      this.transport = nodemailer.createTransport({
        host,
        port,
        secure: port === 465,
        auth: { user, pass },
      });
    } else {
      this.transport = null;
    }
  }

  async send(params: SendEmailParams): Promise<void> {
    if (!this.transport) {
      this.logger.warn(`Email not configured — suppressing "${params.subject}" to ${params.to}`);
      return;
    }

    await this.transport.sendMail({
      from: this.from,
      to: Array.isArray(params.to) ? params.to.join(', ') : params.to,
      subject: params.subject,
      html: params.html,
      text: params.text,
    });
  }

  async sendOutbidNotification(to: string, artworkTitle: string, newBidCents: number, currency: string): Promise<void> {
    const amount = (newBidCents / 100).toFixed(2);
    await this.send({
      to,
      subject: `You've been outbid on "${artworkTitle}"`,
      html: `<p>Someone placed a higher bid of <strong>${currency} ${amount}</strong> on <em>${escapeHtml(artworkTitle)}</em>.</p><p>Visit ARTeuCtion to place a new bid.</p>`,
      text: `You've been outbid on "${artworkTitle}". New highest bid: ${currency} ${amount}.`,
    });
  }

  async sendPaymentConfirmation(to: string, artworkTitle: string, amountCents: number, currency: string): Promise<void> {
    const amount = (amountCents / 100).toFixed(2);
    await this.send({
      to,
      subject: `Payment confirmed for "${artworkTitle}"`,
      html: `<p>Your payment of <strong>${currency} ${amount}</strong> for <em>${escapeHtml(artworkTitle)}</em> has been confirmed.</p>`,
      text: `Payment of ${currency} ${amount} confirmed for "${artworkTitle}".`,
    });
  }

  async sendBookPurchaseConfirmation(to: string, bookTitle: string): Promise<void> {
    await this.send({
      to,
      subject: `Your book is ready: "${bookTitle}"`,
      html: `<p>You can now access <em>${escapeHtml(bookTitle)}</em> in your ARTeuCtion library.</p>`,
      text: `"${bookTitle}" is now available in your library.`,
    });
  }

  /** Anybody can register with the address of somebody else, so the message carries no text of theirs, also not the name. */
  async sendEmailVerification(to: string, token: string): Promise<void> {
    const link = `${appUrl()}/verify-email?token=${token}`;
    await this.send({
      to,
      subject: 'Confirm your ARTeuCtion e-mail address',
      html: `<p>Hello,</p><p>Please confirm that this address is yours:</p><p><a href="${link}">Confirm the address</a></p><p>The link works for 24 hours. If you have no ARTeuCtion account, ignore this message.</p>`,
      text: `Hello,\n\nPlease confirm that this address is yours: ${link}\n\nThe link works for 24 hours. If you have no ARTeuCtion account, ignore this message.`,
    });
  }
}
