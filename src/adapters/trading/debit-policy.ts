import { wrap } from "cockatiel";
import type { DebitOutcome } from "../../usecases/ports.js";
import { StaleToken, UnexpectedStatus, attemptTimeout, circuitPolicy, concurrencyLimit, describeFailure, mayPassSoon, refusedAtOnce, retryPolicy } from "../http/resilience.js";
import type { ResilienceSettings } from "../http/resilience.js";
import type { TokenSource } from "../keycloak/client-credentials-token.js";

export interface DebitPolicySettings extends ResilienceSettings {
  tokens: TokenSource;
}

/** One request to trading. It returns what trading decided and throws whatever else came of it; it stops with the signal. */
export type DebitAttempt = (token: string, signal: AbortSignal) => Promise<DebitOutcome>;

/** The service token could not be had, so this attempt did not reach trading. The cause says why. */
class NoServiceToken extends Error {
  constructor(cause: unknown) {
    super("No service token for trading", { cause });
    this.name = "NoServiceToken";
  }
}

const rootOf = (error: unknown): unknown => (error instanceof NoServiceToken ? error.cause : error);

function reasonOf(error: unknown): string {
  if (error instanceof NoServiceToken) return `no service token: ${describeFailure(error.cause)}`.slice(0, 300);
  const status = error instanceof UnexpectedStatus ? `trading answered ${error.status}${error.code === null ? "" : ` ${error.code}`}: ` : "";
  return `${status}${describeFailure(error)}`.slice(0, 300);
}

/**
 * How a debit is asked for, whichever way it reaches trading. An attempt first gets the service token of the client
 * "payments", then asks trading. Only the second part runs under trading's circuit and timeout: a slow or failing
 * Keycloak says nothing about trading, and has a circuit and a timeout of its own (client-credentials-token.ts).
 * Whatever is left after the retries becomes an outcome, never an exception, and only "debited" and "insufficient" are
 * final.
 */
export class DebitPolicy {
  private readonly limit;
  private readonly retry;
  private readonly trading;

  /** `refusesToken`: whether an attempt failed because trading did not take its token. */
  constructor(
    private readonly settings: DebitPolicySettings,
    private readonly refusesToken: (error: unknown) => boolean,
  ) {
    this.limit = concurrencyLimit(settings);
    this.retry = retryPolicy(settings, (error) => mayPassSoon(rootOf(error)));
    this.trading = wrap(circuitPolicy(settings), attemptTimeout(settings));
  }

  async run(tenantId: string, attempt: DebitAttempt): Promise<DebitOutcome> {
    // A circuit that opens between two attempts refuses the next one, but the first may have reached trading.
    let sent = false;
    let tokenRenewed = false;
    const renewTokenOnce = (error: unknown): never => {
      if (tokenRenewed || !this.refusesToken(error)) throw error;
      tokenRenewed = true;
      this.settings.tokens.forget();
      throw new StaleToken();
    };
    try {
      const attempts = () =>
        this.retry.execute(async () => {
          const token = await this.serviceToken();
          return this.trading.execute(({ signal }) => {
            sent = true;
            return attempt(token, signal).catch(renewTokenOnce);
          });
        });
      return await this.limit.execute(attempts, tenantId);
    } catch (error) {
      if (refusedAtOnce(rootOf(error)) && !sent) return { kind: "not_sent", reason: reasonOf(error) };
      return { kind: "unknown", reason: reasonOf(error) };
    }
  }

  private async serviceToken(): Promise<string> {
    try {
      return await this.settings.tokens.token();
    } catch (error) {
      throw new NoServiceToken(error);
    }
  }
}
