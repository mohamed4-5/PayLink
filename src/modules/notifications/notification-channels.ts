import type { Channel } from './notification-templates.js';

export interface Recipient {
  readonly accountId: string;
  readonly phone: string;
  readonly email: string | null;
}

/** One sender per channel (Observer subscribers of the payment events). */
export interface NotificationChannel {
  readonly channel: Channel;
  send(recipient: Recipient, message: string): Promise<void>;
}

async function postJson(
  url: string,
  body: unknown,
  timeoutMs = 5000,
): Promise<void> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok)
    throw new Error(`Provider answered HTTP ${response.status}`);
}

export class SmsChannel implements NotificationChannel {
  readonly channel = 'SMS' as const;
  constructor(private readonly providerUrl: string) {}
  send(recipient: Recipient, message: string): Promise<void> {
    return postJson(this.providerUrl, { to: recipient.phone, text: message });
  }
}

export class PushChannel implements NotificationChannel {
  readonly channel = 'PUSH' as const;
  constructor(private readonly providerUrl: string) {}
  send(recipient: Recipient, message: string): Promise<void> {
    return postJson(this.providerUrl, {
      accountId: recipient.accountId,
      body: message,
    });
  }
}

export function channelsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): NotificationChannel[] {
  const mock = env.MOCK_BILLERS_URL ?? 'http://localhost:4010';
  return [
    new SmsChannel(env.SMS_PROVIDER_URL ?? `${mock}/sms/send`),
    new PushChannel(env.PUSH_PROVIDER_URL ?? `${mock}/push/send`),
  ];
}
