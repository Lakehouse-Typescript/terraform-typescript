import {
  closeProviderEphemeralResource,
  renewProviderEphemeralResource,
  type ProviderPluginConnection,
} from './process.js';

type DiagnosticsHandler = (diagnostics: unknown) => void;

export class ProviderEphemeralLease {
  private privateState: Buffer;
  private renewTimer: NodeJS.Timeout | undefined;
  private renewal: Promise<void> | undefined;
  private renewalError: unknown;
  private closing = false;
  private closed = false;

  constructor(
    private readonly connection: ProviderPluginConnection,
    private readonly typeName: string,
    private readonly handleDiagnostics: DiagnosticsHandler,
    privateState: Buffer,
    renewAt?: unknown,
  ) {
    this.privateState = privateState;
    this.scheduleRenewal(renewAt);
  }

  async ensureHealthy(): Promise<void> {
    await this.renewal;
    if (this.renewalError !== undefined) throw this.renewalError;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closing = true;
    clearTimeout(this.renewTimer);
    this.renewTimer = undefined;
    await this.renewal;
    this.closed = true;
    const response = await closeProviderEphemeralResource(this.connection, this.typeName, this.privateState);
    this.handleDiagnostics(response.diagnostics);
    if (this.renewalError !== undefined) throw this.renewalError;
  }

  private scheduleRenewal(renewAt: unknown): void {
    const timestamp = timestampMilliseconds(renewAt);
    if (timestamp === undefined || this.closing || this.closed) return;
    const delay = Math.min(2_147_483_647, Math.max(0, timestamp - Date.now()));
    this.renewTimer = setTimeout(() => {
      this.renewTimer = undefined;
      this.renewal = this.renew().catch((error: unknown) => { this.renewalError = error; });
    }, delay);
    this.renewTimer.unref();
  }

  private async renew(): Promise<void> {
    if (this.closing || this.closed) return;
    const response = await renewProviderEphemeralResource(this.connection, this.typeName, this.privateState);
    this.handleDiagnostics(response.diagnostics);
    if (response.private instanceof Uint8Array) this.privateState = Buffer.from(response.private);
    this.scheduleRenewal(response.renew_at);
  }
}

function timestampMilliseconds(value: unknown): number | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const timestamp = value as Record<string, unknown>;
  const seconds = Number(timestamp.seconds ?? 0);
  const nanos = Number(timestamp.nanos ?? 0);
  if (!Number.isFinite(seconds) || !Number.isFinite(nanos)) return undefined;
  const milliseconds = seconds * 1000 + nanos / 1_000_000;
  return Number.isFinite(milliseconds) ? milliseconds : undefined;
}
