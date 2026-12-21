/** Checking the requests that MailFetch sends to your webhook. No client is needed for this. */
import { createHmac, timingSafeEqual } from "node:crypto";
import { types } from "node:util";
import { checkOptions } from "./core.ts";
import { WebhookSignatureError } from "./errors.ts";
import { parseBody, type WebhookEvent, webhookEventFromJson } from "./models.ts";

export interface VerifyWebhookOptions {
  /** The most milliseconds between the signature and now, in both directions. Default: 300 000 (5 minutes). */
  tolerance?: number | undefined;
}

/** The type of a header in Node. Only a single string can be valid. */
export type SignatureHeader = string | readonly string[] | null | undefined;

const MAX_SIGNATURES = 5; // v1 parts checked; more than one only while the API rotates a secret

/**
 * true if `signature` (the MailFetch-Signature header) was made for `body` with `secret` (`whsec_…`) no more than
 * `tolerance` ms from now. A missing or malformed header is false, never an error.
 *
 * `body` must be the raw request body: a Buffer or another Uint8Array. Anything else is a TypeError, and so is an empty
 * secret. Several `v1` parts (a secret rotation) are allowed: true if one matches.
 */
export function verifyWebhook(
  body: Uint8Array,
  signature: SignatureHeader,
  secret: string,
  options: VerifyWebhookOptions = {},
): boolean {
  if (!types.isUint8Array(body)) {
    throw new TypeError(
      "body must be the raw request body as a Buffer or Uint8Array, exactly as received: JSON that was parsed and " +
        'written again has other bytes. Express: express.raw({ type: "application/json" }) on this route. ' +
        "A web Request: Buffer.from(await request.arrayBuffer())",
    );
  }
  if (typeof secret !== "string" || !secret) {
    throw new TypeError(
      "secret must be the webhook's signing secret (whsec_…), for example from your settings",
    );
  }
  checkOptions(options, ["tolerance"]);
  const tolerance = options.tolerance ?? 300_000;
  // NaN would accept a signature of any age.
  if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance < 0) {
    throw new TypeError("tolerance must be a number of milliseconds, 0 or more");
  }
  if (typeof signature !== "string") return false;

  let sentAt: string | undefined;
  const given: string[] = [];
  for (const part of signature.split(",")) {
    const separator = part.indexOf("=");
    if (separator < 0) return false;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name === "t") {
      if (sentAt !== undefined) return false; // a repeated t
      sentAt = value;
    } else if (name === "v1") {
      given.push(value);
    }
  }
  if (sentAt === undefined || !/^[0-9]{1,15}$/.test(sentAt)) return false;
  if (given.length === 0 || given.length > MAX_SIGNATURES) return false;
  if (!given.every((value) => /^[0-9a-f]{64}$/.test(value))) return false;
  if (Math.abs(Date.now() - Number(sentAt) * 1000) > tolerance) return false;

  const expected = createHmac("sha256", secret).update(`${sentAt}.`).update(body).digest();
  // Each one is compared, without an early exit.
  return given.map((value) => timingSafeEqual(expected, Buffer.from(value, "hex"))).includes(true);
}

/**
 * Verify the request like `verifyWebhook()`, then return its event. Throws a WebhookSignatureError if the signature does
 * not match, and a MailFetchError if a verified body is not a MailFetch event.
 */
export function parseWebhook(
  body: Uint8Array,
  signature: SignatureHeader,
  secret: string,
  options: VerifyWebhookOptions = {},
): WebhookEvent {
  if (!verifyWebhook(body, signature, secret, options)) {
    throw new WebhookSignatureError(
      "The MailFetch-Signature does not match this body and secret, or is too old.",
    );
  }
  return parseBody(body, webhookEventFromJson);
}
