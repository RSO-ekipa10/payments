import type { Deposit } from "../domain/deposit.js";
import type { Withdrawal } from "../domain/withdrawal.js";
import { createDeposit, getDeposit } from "./deposits.js";
import type { DepositResult } from "./deposits.js";
import type { PaymentsDeps } from "./ports.js";
import type { TenantCaller } from "./support.js";
import { getWithdrawal, requestWithdrawal } from "./withdrawals.js";
import type { WithdrawalResult } from "./withdrawals.js";

/** The use cases as the web layer sees them, with their dependencies bound: no port, repository or provider in sight. */
export interface UseCases {
  createDeposit(caller: TenantCaller, input: { idempotencyKey: unknown; amount: unknown }): Promise<DepositResult>;
  getDeposit(caller: TenantCaller, id: string): Promise<Deposit>;
  requestWithdrawal(caller: TenantCaller, input: { idempotencyKey: unknown; amount: unknown }): Promise<WithdrawalResult>;
  getWithdrawal(caller: TenantCaller, id: string): Promise<Withdrawal>;
}

export function createUseCases(deps: PaymentsDeps): UseCases {
  return {
    createDeposit: (caller, input) => createDeposit(deps, caller, input),
    getDeposit: (caller, id) => getDeposit(deps, caller, id),
    requestWithdrawal: (caller, input) => requestWithdrawal(deps, caller, input),
    getWithdrawal: (caller, id) => getWithdrawal(deps, caller, id),
  };
}
