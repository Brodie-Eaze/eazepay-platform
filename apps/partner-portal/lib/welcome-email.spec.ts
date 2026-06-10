import { afterEach, describe, expect, it } from 'vitest';
import { buildPartnerWelcomeEmail } from './welcome-email';
import { sendPartnerWelcomeEmail, _resetMockSeenKeys } from './server-email';

/**
 * Partner-portal welcome email — builder + mock send.
 *
 * The builder is pure (no transport), so we assert on the rendered
 * subject/html/text. The send path is exercised against the Resend MOCK
 * (RESEND_API_KEY is unset in the test env), proving the honest "queued"
 * posture: provider === 'mock', stable id keyed off the idempotency key.
 */

afterEach(() => {
  _resetMockSeenKeys();
});

const base = {
  brand: 'medpay' as const,
  contactName: 'Dr. Atlas',
  businessName: 'Atlas Dental Group, LLC',
  loginUrl: 'https://portal.example/v/medpay',
  resetUrl: 'https://portal.example/v/medpay/welcome',
};

describe('buildPartnerWelcomeEmail', () => {
  it('renders a brand-derived subject + both action links (happy path)', () => {
    const email = buildPartnerWelcomeEmail(base);
    expect(email.subject).toBe('Welcome to MedPay — set up your portal');
    // Both CTAs present in HTML…
    expect(email.html).toContain(base.resetUrl);
    expect(email.html).toContain(base.loginUrl);
    // …and in the text part.
    expect(email.text).toContain(`Set your password: ${base.resetUrl}`);
    expect(email.text).toContain(`Sign in: ${base.loginUrl}`);
    // Brand legal entity in the footer (sourced from brand context).
    expect(email.text).toContain('EazePay Financial Services, LLC dba MedPay');
  });

  it('themes the copy per vertical', () => {
    expect(buildPartnerWelcomeEmail({ ...base, brand: 'tradepay' }).subject).toBe(
      'Welcome to TradePay — set up your portal',
    );
    expect(buildPartnerWelcomeEmail({ ...base, brand: 'coachpay' }).subject).toBe(
      'Welcome to CoachPay — set up your portal',
    );
  });

  it("falls back to the parent EazePay surface for 'direct'/'master'", () => {
    expect(buildPartnerWelcomeEmail({ ...base, brand: 'direct' }).subject).toBe(
      'Welcome to EazePay — set up your portal',
    );
  });

  it('escapes adversarial name/business input (no HTML injection)', () => {
    const email = buildPartnerWelcomeEmail({
      ...base,
      contactName: '<script>alert(1)</script>',
      businessName: 'Evil & Co "Ltd"',
    });
    expect(email.html).not.toContain('<script>alert(1)</script>');
    expect(email.html).toContain('&lt;script&gt;');
    expect(email.html).toContain('Evil &amp; Co &quot;Ltd&quot;');
  });

  it('handles empty contact/business names without throwing', () => {
    const email = buildPartnerWelcomeEmail({ ...base, contactName: '', businessName: '' });
    expect(email.subject).toBe('Welcome to MedPay — set up your portal');
    expect(email.html).toContain('Welcome to MedPay');
  });
});

describe('sendPartnerWelcomeEmail (Resend mock)', () => {
  it('queues honestly when RESEND_API_KEY is unset', async () => {
    const result = await sendPartnerWelcomeEmail({
      brand: 'medpay',
      to: 'dr@atlasdental.example',
      idempotencyKey: 'welcome-b_test',
      vars: base,
    });
    expect(result.provider).toBe('mock');
    expect(result.providerMessageId).toBe('mock-welcome-b_test');
    expect(result.sentAt).toBeInstanceOf(Date);
  });

  it('is stable on retry (same idempotency key → same mock id)', async () => {
    const first = await sendPartnerWelcomeEmail({
      brand: 'medpay',
      to: 'dr@atlasdental.example',
      idempotencyKey: 'welcome-b_retry',
      vars: base,
    });
    const second = await sendPartnerWelcomeEmail({
      brand: 'medpay',
      to: 'dr@atlasdental.example',
      idempotencyKey: 'welcome-b_retry',
      vars: base,
    });
    expect(second.providerMessageId).toBe(first.providerMessageId);
  });
});
