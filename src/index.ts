/** Official Node.js SDK for MailFetch, the email testing API: https://mailfetch.dev/docs */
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
} from "./errors.ts";
export type { GetMessageOptions, ListMessagesOptions, Messages } from "./messages.ts";
export type { Attachment, Code, Link, Me, Message, Sender, Usage } from "./models.ts";
export { VERSION } from "./version.ts";
