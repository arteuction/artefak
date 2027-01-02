import { Injectable, Logger } from '@nestjs/common';
import nodemailer, { Transporter } from 'nodemailer';
import { moneyText } from '../common/money-text';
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
        connectionTimeout: 15_000,
        greetingTimeout: 15_000,
        socketTimeout: 60_000,
      });
    } else {
      this.transport = null;
    }
  }

  async send(params: SendEmailParams): Promise<void> {
    if (!this.transport) {
      this.logger.warn(`Email not configured — suppressing "${params.subject}"`);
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

  /** `lines` and the label are plain text. No name: a new account can have the address of somebody else and any text as its name. */
  private letter(to: string, subject: string, lines: string[], link: { label: string; path: string }): Promise<void> {
    const all = ['Hello,', ...lines];
    const url = `${appUrl()}${link.path}`;
    return this.send({
      to,
      subject,
      html: `${all.map((line) => `<p>${escapeHtml(line)}</p>`).join('')}<p><a href="${escapeHtml(url)}">${escapeHtml(link.label)}</a></p>`,
      text: `${all.join('\n\n')}\n\n${link.label}: ${url}`,
    });
  }

  sendOutbidNotification(to: string, lot: { title: string; auctionId: bigint; bestCents: bigint; nextCents: bigint; currency: string }): Promise<void> {
    return this.letter(to, `You have been outbid: ${lot.title}`, [
      `Somebody placed a higher bid on "${lot.title}".`,
      `Highest bid now: ${moneyText(lot.bestCents, lot.currency)}. Your next bid must be at least ${moneyText(lot.nextCents, lot.currency)}.`,
    ], { label: 'Bid again', path: `/auctions/${lot.auctionId}/live` });
  }

  sendOfferAccepted(to: string, offer: { title: string; cents: bigint; currency: string }): Promise<void> {
    return this.letter(to, `Offer accepted: ${offer.title}`, [
      `The offer for "${offer.title}" was accepted.`,
      `Agreed price: ${moneyText(offer.cents, offer.currency)}.`,
      'Please pay for it on the page of your offers. After that you tell us there where to send the work.',
    ], { label: 'Pay for it', path: '/offers' });
  }

  sendLotWon(to: string, lot: { title: string; cents: bigint; currency: string }): Promise<void> {
    return this.letter(to, `You have won: ${lot.title}`, [
      `The auction of "${lot.title}" is over, and your bid of ${moneyText(lot.cents, lot.currency)} has won.`,
      'The page of your won works shows the payment. There you also tell us where to send the work.',
    ], { label: 'See your won works', path: '/wins' });
  }

  sendConfirmCardAgain(to: string, lot: { title: string; until: Date | null }): Promise<void> {
    return this.letter(to, `Please confirm your payment again: ${lot.title}`, [
      `You have won "${lot.title}". Your bank reserves an amount only for some days, and that time is over. No money was taken.`,
      `Please confirm the payment again on the page of your won works${lot.until ? `, before ${lot.until.toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}. After that the sale can be ended.`,
    ], { label: 'Confirm the payment', path: '/wins' });
  }

  sendLotSold(to: string, lot: { title: string; cents: bigint; currency: string }): Promise<void> {
    return this.letter(to, `Sold in the auction: ${lot.title}`, [
      `"${lot.title}" was sold for ${moneyText(lot.cents, lot.currency)}.`, 'Please keep the work ready, but do not send it before we have agreed on the delivery with you.',
    ], { label: 'See your sales', path: '/dashboard/sales' });
  }

  sendReserveNotMet(to: string, lot: { title: string; cents: bigint; currency: string }): Promise<void> {
    return this.letter(to, `Please decide about the highest bid: ${lot.title}`, [
      `The auction of "${lot.title}" is over. The highest bid is ${moneyText(lot.cents, lot.currency)}, less than your reserve price.`,
      'You can accept it or keep the work. The bidder waits for your answer.',
    ], { label: 'Decide', path: '/dashboard/sales' });
  }

  sendShipped(to: string, shipment: { title: string; carrier: string; trackingNumber: string }, path: '/wins' | '/offers' = '/wins'): Promise<void> {
    return this.letter(to, `On its way: ${shipment.title}`, [
      `We have sent "${shipment.title}" to you.`, `Carrier: ${shipment.carrier}. Tracking number: ${shipment.trackingNumber}.`,
    ], { label: path === '/wins' ? 'See your won works' : 'See your offers', path });
  }

  sendOfferReceived(to: string, offer: { title: string; cents: bigint; currency: string }): Promise<void> {
    return this.letter(to, `An offer for ${offer.title}`, [
      `Somebody offers ${moneyText(offer.cents, offer.currency)} for "${offer.title}".`, 'You can accept it, name another price or refuse.',
    ], { label: 'Answer', path: '/gallery/offers' });
  }

  sendOfferCountered(to: string, offer: { title: string; cents: bigint; currency: string }): Promise<void> {
    return this.letter(to, `Another price for ${offer.title}`, [
      `The seller answered your offer for "${offer.title}" with ${moneyText(offer.cents, offer.currency)}.`, 'You can accept this price or refuse.',
    ], { label: 'Answer', path: '/offers' });
  }

  sendConsignmentChanges(to: string, consignment: { title: string; gallery: string | null; reason: string }): Promise<void> {
    return this.letter(to, `Changes requested: ${consignment.title}`, [
      `${consignment.gallery ?? 'The gallery'} looked at your consignment of "${consignment.title}" and asks for changes.`,
      `Reason: ${consignment.reason}`,
    ], { label: 'See your consignments', path: '/gallery/consignments' });
  }

  sendReportAnswered(to: string, answer: { title: string | null; text: string }): Promise<void> {
    return this.letter(to, 'Our answer to your report', [
      `We have looked at the problem that you reported${answer.title ? ` with "${answer.title}"` : ''}.`, `Our answer: ${answer.text}`,
    ], { label: 'See your reports', path: '/reports' });
  }

  /** `sells`: the role can add works. The one of a curator, for example, cannot. */
  sendApplicationReviewed(to: string, { approved, note, sells }: { approved: boolean; note: string | null; sells: boolean }): Promise<void> {
    const remark = note ? [`A note from us: ${note}`] : [];
    if (!approved) return this.letter(to, 'Your application as an artist', [
      'We have looked at your application and cannot accept it as it is.', `Reason: ${note ?? 'none was given'}`, 'You can change it and send it again.',
    ], { label: 'See your application', path: '/dashboard/profile' });
    return sells
      ? this.letter(to, 'You can now sell your art on ARTeuCtion', ['We have approved your application as an artist. Your profile is public now, and you can add your works.', ...remark], { label: 'Add a work', path: '/dashboard/artworks/new' })
      : this.letter(to, 'Your profile as an artist is public', ['We have approved your application as an artist. Your profile is public now. Your account cannot add works yet. Please write to us if you want to sell here.', ...remark], { label: 'See your profile', path: '/dashboard/profile' });
  }

  sendOperationalAlerts(to: string, messages: string[]): Promise<void> {
    return this.letter(to, `ARTeuCtion needs you: ${messages.length === 1 ? 'one thing' : `${messages.length} things`} to look at`, [
      ...messages, 'You get this once a day for as long as it stays so.',
    ], { label: 'See what is open', path: '/admin/operations' });
  }

  /** To the buyer of a direct sale, who gives the address only after the payment. */
  sendSalePaid(to: string, sale: { title: string; cents: bigint; currency: string }): Promise<void> {
    return this.letter(to, `Payment received: ${sale.title}`, [
      `We have received your payment of ${moneyText(sale.cents, sale.currency)} for "${sale.title}".`, 'Please tell us on the page of your offers where to send the work.',
    ], { label: 'Give the address', path: '/offers' });
  }

  sendSalePaidToSeller(to: string, sale: { title: string; cents: bigint; currency: string }): Promise<void> {
    return this.letter(to, `Paid: ${sale.title}`, [
      `The buyer has paid ${moneyText(sale.cents, sale.currency)} for "${sale.title}".`,
    ], { label: 'See your sales', path: '/dashboard/sales' });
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

  /** The code is behind a `#`, which browsers do not send. So it is in no log of a server. */
  sendPasswordReset(to: string, token: string): Promise<void> {
    return this.letter(to, 'Choose a new ARTeuCtion password', [
      'Somebody asked for a new password for your ARTeuCtion account. The link below works once and for one hour.',
      'If it was not you, ignore this message. Your password stays as it is.',
    ], { label: 'Choose a new password', path: `/reset-password#token=${token}` });
  }

  sendPasswordChanged(to: string, byLink: boolean): Promise<void> {
    return this.letter(to, 'Your ARTeuCtion password was changed', [
      byLink ? 'The password of your ARTeuCtion account was changed, and every device was signed out.'
        : 'The password of your ARTeuCtion account was changed on its account page, and every other device was signed out.',
      `If it was not you, choose a new password now.${byLink ? ' Also change the password of this mailbox, because the change was made with a link that was sent to it.' : ''}`,
    ], { label: 'Choose a new password', path: '/forgot-password' });
  }

  /** To the new address. Anybody can type the address of somebody else, so the message carries no text of theirs. */
  sendEmailChange(to: string, token: string): Promise<void> {
    return this.letter(to, 'Confirm your new ARTeuCtion e-mail address', [
      'Somebody wants to use this address for their ARTeuCtion account. If it was you, open the link below while you are signed in. It works once and for one hour.',
      'If it was not you, ignore this message. Then nothing changes.',
    ], { label: 'Use this address', path: `/confirm-email#token=${token}` });
  }

  /** To the old address. It does not name the new one, because this mailbox may have a new owner. */
  sendEmailChanged(to: string): Promise<void> {
    return this.letter(to, 'Your ARTeuCtion e-mail address was changed', [
      'Your ARTeuCtion account has a new e-mail address. Sign in with that one from now on. We will not write to this address again.',
      'If it was not you, please contact us at once.',
    ], { label: 'Open ARTeuCtion', path: '/' });
  }
}
