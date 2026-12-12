/** package.json facts used by module detection, entrypoints and the tech profile. */
export type PackageJsonFacts = {
  name: string | null;
  version: string | null;
  description: string | null;
  main: string | null;
  bin: string[];
  scripts: Array<{ name: string; command: string }>;
  dependencies: string[];
  devDependencies: string[];
  workspaces: string[];
};

const EMPTY: PackageJsonFacts = {
  name: null,
  version: null,
  description: null,
  main: null,
  bin: [],
  scripts: [],
  dependencies: [],
  devDependencies: [],
  workspaces: [],
};

function stringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return [];
}

export function parsePackageJson(text: string): { facts: PackageJsonFacts; error: string | null } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { facts: EMPTY, error: `package.json is not valid JSON: ${(error as Error).message}` };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return { facts: EMPTY, error: "package.json is not a JSON object." };
  const record = raw as Record<string, unknown>;
  const stringValue = (value: unknown) => (typeof value === "string" ? value : null);
  const scripts = record["scripts"];
  const bin = record["bin"];
  const workspaces = record["workspaces"];
  return {
    facts: {
      name: stringValue(record["name"]),
      version: stringValue(record["version"]),
      description: stringValue(record["description"]),
      main: stringValue(record["main"]),
      bin:
        typeof bin === "string"
          ? [bin]
          : bin && typeof bin === "object"
            ? Object.values(bin as Record<string, unknown>).filter(
                (value): value is string => typeof value === "string",
              )
            : [],
      scripts:
        scripts && typeof scripts === "object"
          ? Object.entries(scripts as Record<string, unknown>)
              .filter((entry): entry is [string, string] => typeof entry[1] === "string")
              .map(([name, command]) => ({ name, command }))
          : [],
      dependencies:
        record["dependencies"] && typeof record["dependencies"] === "object"
          ? Object.keys(record["dependencies"] as Record<string, unknown>)
          : [],
      devDependencies:
        record["devDependencies"] && typeof record["devDependencies"] === "object"
          ? Object.keys(record["devDependencies"] as Record<string, unknown>)
          : [],
      workspaces: Array.isArray(workspaces)
        ? stringArray(workspaces)
        : workspaces && typeof workspaces === "object"
          ? stringArray((workspaces as Record<string, unknown>)["packages"])
          : [],
    },
    error: null,
  };
}
