import { describe, expect, it } from 'vitest';
import { channelsFor, renderMessage } from './notification-templates.js';

const base = {
  paymentId: 'p',
  reference: 'PAY-1',
  recipientAccountId: 'a',
  amountPiasters: '35000',
  totalPiasters: '35250',
};

describe('notification templates', () => {
  it('includes amount and reference on completion', () => {
    expect(renderMessage({ ...base, type: 'COMPLETED' }, 'SMS')).toBe(
      'PayLink: your payment of 350.00 EGP (total 352.50 EGP incl. fee) was completed. Ref PAY-1.',
    );
    expect(renderMessage({ ...base, type: 'COMPLETED' }, 'PUSH')).toContain(
      'PAY-1',
    );
  });
  it('states a clear reason on failure', () => {
    expect(
      renderMessage(
        { ...base, type: 'FAILED', reason: 'Water account is closed' },
        'SMS',
      ),
    ).toContain('failed: Water account is closed');
  });
  it('tells the customer an Unknown payment is being processed', () => {
    expect(renderMessage({ ...base, type: 'UNKNOWN' }, 'PUSH')).toContain(
      'being processed',
    );
  });
  it('sends SMS and push for final results', () => {
    expect(channelsFor('COMPLETED')).toEqual(['SMS', 'PUSH']);
    expect(channelsFor('FAILED')).toEqual(['SMS', 'PUSH']);
    expect(channelsFor('UNKNOWN')).toEqual(['PUSH']);
  });
});
