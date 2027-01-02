/**
 * Phase 0.6 — EmailService unit tests
 *
 * EM1  send — logs warning and no-ops when not configured
 * EM2  send — calls transport.sendMail when configured
 * EM3  user text is escaped in HTML
 * EM4  sendOutbidNotification — formats amount correctly
 * EM5  sendSalePaid — formats amount correctly
 * EM6  sendBookPurchaseConfirmation — delegates to send
 * EM7  sendEmailVerification — includes token link in email body
 */

import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { moneyText } from '../common/money-text';
import { EmailService } from './email.service';

describe('Phase 0.6 — EmailService', () => {
  let svc: EmailService;
  const LOT = { title: 'Starry Night', auctionId: 7n, bestCents: 150005n, nextCents: 160005n, currency: 'eur' };

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [EmailService],
    }).compile();
    svc = module.get(EmailService);
  });

  it('EM1: send — no-ops and logs warning when transport not configured', async () => {
    // In test environment MAIL_HOST is not set, so enabled is false
    expect(svc.enabled).toBe(false);
    await expect(svc.send({ to: 'test@example.com', subject: 'Hi', html: '<p>Hi</p>' })).resolves.not.toThrow();
  });

  it('EM2: send — calls transport.sendMail when configured', async () => {
    const mockSendMail = (jest.fn() as any).mockResolvedValue({ messageId: 'test-id' });
    (svc as any).transport = { sendMail: mockSendMail };
    (svc as any).enabled = true;

    await svc.send({ to: 'user@example.com', subject: 'Test', html: '<p>Test</p>' });

    expect(mockSendMail).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'user@example.com', subject: 'Test' })
    );

    (svc as any).transport = null;
    (svc as any).enabled = false;
  });

  it('EM3: names and titles stay text in a message', async () => {
    const sendSpy = jest.spyOn(svc, 'send').mockResolvedValue(undefined);
    await svc.sendSalePaid('user@example.com', { title: '<a href="https://evil.test">Win</a>', cents: 100n, currency: 'EUR' });
    await svc.sendOutbidNotification('user@example.com', { ...LOT, title: '<img src=x>' });
    await svc.sendConsignmentChanges('user@example.com', { title: 'A', gallery: null, reason: '<img src=x>' });
    for (const [message] of sendSpy.mock.calls as any) expect(message.html).not.toMatch(/evil\.test">|<img/);
    sendSpy.mockRestore();
  });

  it('EM4: sendOutbidNotification — formats EUR amount correctly', async () => {
    const sendSpy = jest.spyOn(svc, 'send').mockResolvedValue(undefined);
    await svc.sendOutbidNotification('buyer@example.com', LOT);
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({ subject: expect.stringContaining('outbid') })
    );
    const call = (sendSpy.mock.calls[0] as any)[0];
    expect(call.html).toContain('EUR 1500.05');
    expect(call.text).toContain('EUR 1600.05');
    expect(call.text).toContain('/auctions/7/live');
    sendSpy.mockRestore();
  });

  it('amounts are exact, also beyond the precision of floating point', () => {
    expect(moneyText(9007199254740993n, 'EUR')).toBe('EUR 90071992547409.93');
    expect(moneyText(5, 'eur')).toBe('EUR 0.05');
  });

  it('EM5: sendSalePaid — formats amount in text', async () => {
    const sendSpy = jest.spyOn(svc, 'send').mockResolvedValue(undefined);
    await svc.sendSalePaid('buyer@example.com', { title: 'Mona Lisa', cents: 250000n, currency: 'EUR' });
    const call = (sendSpy.mock.calls[0] as any)[0];
    expect(call.text).toContain('2500.00');
    sendSpy.mockRestore();
  });

  it('EM6: sendBookPurchaseConfirmation — delegates to send', async () => {
    const sendSpy = jest.spyOn(svc, 'send').mockResolvedValue(undefined);
    await svc.sendBookPurchaseConfirmation('reader@example.com', 'Art History Vol. 1');
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({ subject: expect.stringContaining('Art History Vol. 1') })
    );
    sendSpy.mockRestore();
  });

  it('EM7: sendEmailVerification — includes token in email link', async () => {
    const sendSpy = jest.spyOn(svc, 'send').mockResolvedValue(undefined);
    await svc.sendEmailVerification('user@example.com', 'abc123token');
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({ subject: expect.stringContaining('Confirm') })
    );
    const call = (sendSpy.mock.calls[0] as any)[0];
    expect(call.text).toContain('abc123token');
    sendSpy.mockRestore();
  });

  it('EM8: a password link carries its code behind the #, which browsers do not send to servers', async () => {
    const sendSpy = jest.spyOn(svc, 'send').mockResolvedValue(undefined);
    await svc.sendPasswordReset('ana@example.com', 'a.b_c-d.e');
    const [{ to, html, text }] = sendSpy.mock.calls[0] as any;
    expect(to).toBe('ana@example.com');
    for (const part of [html, text]) expect(part).toMatch(/https?:\/\/[^/]+\/reset-password#token=a\.b_c-d\.e/);
    for (const byLink of [true, false]) await svc.sendPasswordChanged('ana@example.com', byLink);
    const [, [first], [second]] = sendSpy.mock.calls as any;
    for (const mail of [first, second]) expect(mail.text).toContain('/forgot-password');
    expect([first, second].map((mail) => mail.text.includes('password of this mailbox'))).toEqual([true, false]); // only then somebody read the mailbox
    sendSpy.mockRestore();
  });

  it('EM9: a new address gets a link with its code behind the #, and the old one learns no new address', async () => {
    const sendSpy = jest.spyOn(svc, 'send').mockResolvedValue(undefined);
    await svc.sendEmailChange('new@example.com', 'a.b_c-d.e');
    await svc.sendEmailChanged('old@example.com');
    const [[first], [second]] = sendSpy.mock.calls as any;
    expect(first.to).toBe('new@example.com');
    for (const part of [first.html, first.text]) expect(part).toMatch(/https?:\/\/[^/]+\/confirm-email#token=a\.b_c-d\.e/);
    expect(second.to).toBe('old@example.com');
    expect(second.text).not.toContain('new@example.com');
    sendSpy.mockRestore();
  });
});
