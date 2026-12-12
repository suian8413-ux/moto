import "./config.js";
import { readPublicMaterial, AccessError } from "./operations/acquisition.js";

// Free, read-only check of the public acquisition layer against the live network.
// It never calls Search, Fetch or a model, so it costs nothing and can be re-run.
const targets = process.argv.slice(2).length
  ? process.argv.slice(2)
  : [
      "https://github.com/earendil-works/pi",
      "https://github.com/earendil-works/pi/blob/main/README.md",
      "https://github.com/earendil-works/pi/tree/main/packages",
      "https://ar5iv.labs.arxiv.org/html/2405.15793",
      "https://pypi.org/project/requests/",
      "https://example.org/",
    ];
const signal = AbortSignal.timeout(90_000);
let failures = 0;
for (const url of targets) {
  const started = Date.now();
  try {
    const material = await readPublicMaterial(url, signal);
    const relations = Array.isArray(material.metadata.relations) ? material.metadata.relations.length : 0;
    console.info(
      JSON.stringify({
        url,
        status: "ok",
        kind: material.materialKind,
        completeness: material.completeness,
        characters: material.body.length,
        relations,
        acquiredFrom: material.metadata.acquiredFrom ?? "direct",
        ms: Date.now() - started,
      }),
    );
  } catch (error) {
    const status = error instanceof AccessError ? error.status : "error";
    if (status === "error") failures += 1;
    console.info(
      JSON.stringify({
        url,
        status,
        message: error instanceof Error ? error.message : String(error),
        ms: Date.now() - started,
      }),
    );
  }
}
if (failures) {
  console.error(`${failures} unexpected failure(s); a public page must fail with a classified AccessError.`);
  process.exit(1);
}
console.info("Public reads completed: access status is classified, nothing was written.");
