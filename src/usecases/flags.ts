/**
 * The switches of the service (ADR-073), each with what counts while no valid file says otherwise. Off refuses a new
 * deposit or withdrawal; what has begun goes on.
 */
export const FLAG_DEFAULTS = { deposits: true, withdrawals: true };

export type FlagName = keyof typeof FLAG_DEFAULTS;
