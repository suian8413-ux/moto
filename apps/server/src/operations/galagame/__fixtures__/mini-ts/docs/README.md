# Mini TS fixture

A deliberately small project used by the GalaGame learning module's offline tests.

## Getting started

Install dependencies, then run the checks:

```bash
# this hash is a shell comment, not a heading
pnpm install
pnpm test
```

### Configuration

Only the default configuration exists today; the plugin loader is not implemented.

## Architecture

```ts
# neither is this one
export const example = 1;
```

## Maintenance

The fixture is intentionally tiny so every assertion can pin exact line numbers.
