import { v7 as uuidv7 } from "uuid";
import type { Clock, IdGenerator } from "../usecases/ports.js";

export const systemClock: Clock = { now: () => new Date() };

/** The service makes its ids (UUIDv7, ordered by time) rather than the database. */
export const randomIds: IdGenerator = { newId: () => uuidv7() };
