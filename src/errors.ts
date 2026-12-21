/** Base class of every error of this package. Only a bad argument (TypeError) and your own abort reason are not one. */
export class MailFetchError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/**
 * The API answered with an error status. Decide by `code` and `retryable`; `apiMessage` is for people and can change.
 */
export class APIError extends MailFetchError {
  readonly status: number;
  readonly code: string;
  readonly apiMessage: string;
  readonly retryable: boolean;
  readonly requestId: string | null;
  /** Seconds, as the API sends it; null when unknown. */
  readonly retryAfter: number | null;

  constructor(
    status: number,
    code: string,
    apiMessage: string,
    retryable: boolean,
    requestId: string | null,
    retryAfter: number | null = null,
  ) {
    super(`${status} ${code}: ${apiMessage}${requestId ? ` (request_id ${requestId})` : ""}`);
    this.status = status;
    this.code = code;
    this.apiMessage = apiMessage;
    this.retryable = retryable;
    this.requestId = requestId;
    this.retryAfter = retryAfter;
  }
}

/** 401: the API key is missing, malformed, unknown or revoked. */
export class AuthenticationError extends APIError {}

/** 402: the plan allows no more claimed addresses or webhooks. */
export class LimitReachedError extends APIError {}

/** 403: the key is valid, but the account is suspended. */
export class PermissionDeniedError extends APIError {}

/** 404: the message, address, attachment or domain does not exist (or belongs to another account). */
export class NotFoundError extends APIError {}

/** 409: for example the address is held by another account. */
export class ConflictError extends APIError {}

/** 422: a parameter or field is not valid; the message names it. */
export class ValidationError extends APIError {}

/** 429: too many requests in this second. `retryAfter` is in seconds, when known. */
export class RateLimitError extends APIError {}

/** The API could not be reached, the connection was cut, or the HTTP request timed out. */
export class MailFetchConnectionError extends MailFetchError {}
