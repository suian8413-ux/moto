import { slugify, titleOf } from "./util.js";
import type { Greeting } from "./types.js";

/** Application title shared with util.ts. */
export const APP_TITLE = "Mini TS";

/** Holds the greeting budget and hands out one greeting per validated name. */
export class GreetingService {
  private readonly seen = new Set<string>();

  constructor(private readonly budget = 3) {}

  /** Validate one name and return its greeting. */
  greet(name: string): Greeting {
    const key = slugify(name);
    this.seen.add(key);
    return { id: key, message: titleOf(name) };
  }

  get remaining(): number {
    return Math.max(0, this.budget - this.seen.size);
  }
}

export function validateBudget(value: number): number {
  return Math.max(0, Math.trunc(value));
}
