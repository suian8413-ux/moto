/** Turn a display name into a stable identifier. */
export function slugify(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, "-");
}

// Circular on purpose: app.ts imports slugify back, so the fixture contains a real
// import cycle for the graph test. Nothing here reads APP_TITLE at module init time.
import { APP_TITLE } from "./app.js";

export const TITLE_PREFIX = "[mini]";

export function titleOf(name: string): string {
  return `${APP_TITLE} ${TITLE_PREFIX} ${slugify(name)}`;
}
