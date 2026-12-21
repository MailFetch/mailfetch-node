import type { MailFetch } from "./client.ts";
import { claimRequest, listAddressesRequest, releaseRequest } from "./core.ts";
import { type Address, addressesFromJson, addressFromJson, parseBody } from "./models.ts";

/** `mf.addresses` */
export class Addresses {
  readonly #client: MailFetch;

  /** @internal */
  constructor(client: MailFetch) {
    this.#client = client;
  }

  /** Reserve `local@domain` (no account code). Claiming one you hold already returns it. */
  claim(local: string, domain: string): Promise<Address> {
    return this.#client._operation(async (signal) =>
      parseBody((await this.#client._call(claimRequest(local, domain), signal)).body, addressFromJson),
    );
  }

  release(address: string): Promise<void> {
    return this.#client._operation(async (signal) => {
      await this.#client._call(releaseRequest(address), signal);
    });
  }

  /** Your claimed addresses, newest first. */
  list(): Promise<Address[]> {
    return this.#client._operation(async (signal) =>
      parseBody((await this.#client._call(listAddressesRequest, signal)).body, addressesFromJson),
    );
  }
}
