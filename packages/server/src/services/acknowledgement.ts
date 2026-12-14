import type { OneSubServerConfig, ValidateReceiptRequest } from '@onesub/shared';
import { getAppRegistry } from '../apps.js';
import { log } from '../logger.js';
import { performGoogleAction } from '../providers/google.js';

export interface GoogleJob {
  operation: Parameters<typeof performGoogleAction>[0];
  packageName: string;
  appId?: string;
  productId: string;
  receipt: string;
  created: number;
}

/** A lease becomes available again in two minutes if the process dies. */
export interface GoogleOutbox {
  lease(): Promise<{ id: string; payload: GoogleJob } | undefined>;
  complete(id: string): Promise<void>;
}

export function googleJob(
  input: ValidateReceiptRequest,
  google: OneSubServerConfig['google'],
  operation: GoogleJob['operation'],
): GoogleJob | undefined {
  if (input.platform !== 'google' || !google?.packageName || google.mockMode) return;
  const { appId, receipt, productId } = input;
  return { appId, receipt, productId, operation, packageName: google.packageName, created: Date.now() };
}

/** One worker per middleware. Polling also recovers work after a restart. */
export class GoogleAcknowledgements {
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;

  start(config: OneSubServerConfig, ...outboxes: (GoogleOutbox | undefined)[]): void {
    if (this.timer || !outboxes.length || outboxes.some((box) => !box)) {
      throw new Error('GoogleAcknowledgements requires a fresh worker and durable stores for both routes');
    }
    const registry = getAppRegistry(config);
    const drain = async (box: GoogleOutbox) => {
      try {
        while (this.timer) {
          const job = await box.lease();
          if (!job) break;
          const { appId, operation, packageName, receipt, productId, created } = job.payload;
          const google = registry.configFor({ appId }).google;
          if (Date.now() - created >= 72 * 3600_000) {
            log.error('[onesub/google] Job expired — check refund status', { kind: operation, packageName, productId });
          } else if (!google || google.packageName !== packageName || google.mockMode || !google.serviceAccountKey) {
            log.error('[onesub/google] Missing matching credentials', { packageName });
            continue;
          } else if (!await performGoogleAction(operation, receipt, productId, google)) {
            continue; // Leave the lease to expire before retrying.
          }
          await box.complete(job.id);
        }
      } catch {
        log.error('[onesub/google] Outbox unavailable');
      }
    };
    const tick = () => {
      this.running ??= Promise.all(outboxes.map((box) => drain(box!))).then(() => { this.running = undefined; });
    };
    this.timer = setInterval(tick, 5000);
    this.timer.unref();
    tick();
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }
}
