/** Connection settings for each biller, read from the environment. */
export interface BillerIntegrationConfig {
  readonly electroCoBaseUrl: string;
  readonly aquaCoBaseUrl: string;
  readonly topUpNetBaseUrl: string;
  readonly callbackBaseUrl: string;
  readonly callbackToken: string;
}

export function billerConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): BillerIntegrationConfig {
  const mock = env.MOCK_BILLERS_URL ?? 'http://localhost:4010';
  return {
    electroCoBaseUrl: env.ELECTROCO_BASE_URL ?? `${mock}/electroco`,
    aquaCoBaseUrl: env.AQUACO_BASE_URL ?? `${mock}/aquaco`,
    topUpNetBaseUrl: env.TOPUPNET_BASE_URL ?? `${mock}/topupnet`,
    callbackBaseUrl: env.PAYLINK_CALLBACK_BASE_URL ?? 'http://localhost:3000',
    callbackToken: env.BILLER_CALLBACK_TOKEN ?? 'dev-callback-token',
  };
}
