import type { Deposit } from "../domain/deposit.js";
import { createDeposit, getDeposit } from "./deposits.js";
import type { DepositResult } from "./deposits.js";
import type { PaymentsDeps } from "./ports.js";
import type { TenantCaller } from "./support.js";

/** The use cases as the web layer sees them, with their dependencies bound: no port, repository or provider in sight. */
export interface UseCases {
  createDeposit(caller: TenantCaller, input: { idempotencyKey: unknown; amount: unknown }): Promise<DepositResult>;
  getDeposit(caller: TenantCaller, id: string): Promise<Deposit>;
}

export function createUseCases(deps: PaymentsDeps): UseCases {
  return {
    createDeposit: (caller, input) => createDeposit(deps, caller, input),
    getDeposit: (caller, id) => getDeposit(deps, caller, id),
  };
}
