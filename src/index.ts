/** Official Node.js SDK for MailFetch, the email testing API: https://mailfetch.dev/docs */
export type { Addresses } from "./addresses.ts";
export { MailFetch, type MailFetchOptions, type NewAddressOptions, type WaitOptions } from "./client.ts";
export {
  APIError,
  AuthenticationError,
  ConflictError,
  LimitReachedError,
  MailFetchConnectionError,
  MailFetchError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
  ValidationError,
  WaitTimeoutError,
  WebhookSignatureError,
} from "./errors.ts";
export type { GetMessageOptions, ListMessagesOptions, Messages } from "./messages.ts";
export type {
  Address,
  Attachment,
  Code,
  Delivery,
  Link,
  Me,
  Message,
  Sender,
  Usage,
  Webhook,
  WebhookCreated,
  WebhookEvent,
} from "./models.ts";
export type { Stream, StreamOptions } from "./stream.ts";
export { VERSION } from "./version.ts";
export { parseWebhook, type SignatureHeader, type VerifyWebhookOptions, verifyWebhook } from "./webhook.ts";
export type { CreateWebhookOptions, ListDeliveriesOptions, Webhooks } from "./webhooks.ts";
