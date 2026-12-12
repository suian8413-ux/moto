/** Shape of one greeting produced by the fixture service. */
export type Greeting = { id: string; message: string };

/** Minimal interface implemented by the fixture's greeting service. */
export interface Greeter {
  greet(name: string): Greeting;
}
