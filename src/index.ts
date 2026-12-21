/** Official Node.js SDK for MailFetch, the email testing API: https://mailfetch.dev/docs */
export { MailFetch, type MailFetchOptions, type NewAddressOptions } from "./client.ts";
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
} from "./errors.ts";
export type { Me, Usage } from "./models.ts";
export { VERSION } from "./version.ts";
