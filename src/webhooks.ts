import type { MailFetch } from "./client.ts";
import {
  type ApiRequest,
  checkLimit,
  checkOptions,
  createWebhookRequest,
  deleteWebhookRequest,
  deliveriesRequest,
  enableWebhookRequest,
  listWebhooksRequest,
  pageSize,
  retryDeliveryRequest,
  testWebhookRequest,
} from "./core.ts";
import {
  type Delivery,
  deliveryFromJson,
  deliveryPageFromJson,
  parseBody,
  type Webhook,
  type WebhookCreated,
  webhookCreatedFromJson,
  webhookFromJson,
  webhooksFromJson,
} from "./models.ts";

export interface CreateWebhookOptions {
  /** An exact address, or an exact tag. Default: every message. */
  filterTo?: string | undefined;
}

export interface ListDeliveriesOptions {
  /** The most deliveries to return in total, not the page size. Default: all. */
  limit?: number | undefined;
}

/** `mf.webhooks` */
export class Webhooks {
  readonly #client: MailFetch;

  /** @internal */
  constructor(client: MailFetch) {
    this.#client = client;
  }

  /**
   * Create a webhook for `url` (public https).
   *
   * The answer has the signing secret, shown only this once. Never sent again after a cut connection: check `list()`
   * before creating it again.
   */
  create(url: string, options: CreateWebhookOptions = {}): Promise<WebhookCreated> {
    return this.#send(() => {
      checkOptions(options, ["filterTo"]);
      return createWebhookRequest(url, options.filterTo);
    }, webhookCreatedFromJson);
  }

  /** Your webhooks, newest first. */
  list(): Promise<Webhook[]> {
    return this.#send(() => listWebhooksRequest, webhooksFromJson);
  }

  /** Delete the webhook and its deliveries, also the pending ones. */
  delete(webhookId: string): Promise<void> {
    return this.#client._operation(async (signal) => {
      await this.#client._call(deleteWebhookRequest(webhookId), signal);
    });
  }

  /** Turn a disabled webhook on again and reset its failure count. */
  enable(webhookId: string): Promise<Webhook> {
    return this.#send(() => enableWebhookRequest(webhookId), webhookFromJson);
  }

  /** Queue a test event (`test: true`, one attempt); if one is still pending, return that one. */
  test(webhookId: string): Promise<Delivery> {
    return this.#send(() => testWebhookRequest(webhookId), deliveryFromJson);
  }

  /** Iterate (`for await`) over the deliveries of a webhook, newest first, across all pages. */
  deliveries(
    webhookId: string,
    options: ListDeliveriesOptions = {},
  ): AsyncGenerator<Delivery, void, undefined> {
    checkOptions(options, ["limit"]);
    const { limit } = options;
    checkLimit(limit);
    const request = (returned: number, cursor: string | null) =>
      deliveriesRequest(webhookId, pageSize(limit, returned), cursor);
    return this.#client._paginate(request, limit, deliveryPageFromJson);
  }

  /** Give a failed delivery one more attempt now. Never sent again after a cut connection. */
  retry(webhookId: string, deliveryId: string): Promise<Delivery> {
    return this.#send(() => retryDeliveryRequest(webhookId, deliveryId), deliveryFromJson);
  }

  /** `request` is built inside the call, so that a bad argument rejects like every other error. */
  #send<T>(request: () => ApiRequest, parse: (data: unknown) => T): Promise<T> {
    return this.#client._operation(async (signal) =>
      parseBody((await this.#client._call(request(), signal)).body, parse),
    );
  }
}
