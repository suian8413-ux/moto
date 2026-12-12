/**
 * What the learning module refuses to index.
 *
 * The vendored noise problem is real: Mote's services/voice-inference alone holds
 * 4,087 files and ~6 GB of model weights. Without this layer the outline would be
 * about Python experiments rather than the product.
 */
const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  "dist",
  "build",
  "out",
  "coverage",
  ".local",
  ".workbuddy",
  ".workbuddy-ai",
  ".probe-playwright",
  ".vite",
  ".turbo",
  ".next",
  ".nuxt",
  ".cache",
  ".pytest_cache",
  "__pycache__",
  ".venv",
  "venv",
  "env",
  ".mypy_cache",
  ".ruff_cache",
  "playwright-report",
  "test-results",
  "third_party",
  "models",
  "engines",
  "logs",
  ".tmp_rvc_distill",
  ".tmp_probe",
  "ai_iteration",
  ".idea",
  ".vs",
]);

// Extensions whose content is never a teaching object: binaries, archives, media,
// and model weights. They are counted as ignored rather than indexed as assets so a
// stray 2.8 GB .gguf cannot slow an import down.
const IGNORED_FILE_SUFFIXES = [
  ".gguf",
  ".pth",
  ".onnx",
  ".ckpt",
  ".safetensors",
  ".bin",
  ".dll",
  ".exe",
  ".so",
  ".dylib",
  ".node",
  ".zip",
  ".tar",
  ".gz",
  ".7z",
  ".rar",
  ".wav",
  ".pcm",
  ".mp3",
  ".flac",
  ".m4a",
  ".mp4",
  ".webm",
  ".ogg",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".bmp",
  ".xlsx",
  ".pptx",
  ".pyc",
  ".pyo",
  ".class",
  ".jar",
  ".wasm",
  ".map",
  ".log",
];

/** Files above this size are recorded as "file" level only, never parsed. */
export const MAX_PARSE_BYTES = 512 * 1024;
/** Files above this size are not indexed at all; the importer reports the count. */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

export type IgnoreDecision = { ignored: true; reason: string } | { ignored: false };

export function ignoreDecision(relPath: string, name: string, isDirectory: boolean): IgnoreDecision {
  if (isDirectory) {
    if (IGNORED_DIRS.has(name.toLowerCase())) return { ignored: true, reason: "ignored_directory" };
    return { ignored: false };
  }
  const lower = name.toLowerCase();
  const suffix = IGNORED_FILE_SUFFIXES.find((candidate) => lower.endsWith(candidate));
  if (suffix) return { ignored: true, reason: `binary${suffix}` };
  if (lower.endsWith(".tsbuildinfo")) return { ignored: true, reason: "build_info" };
  if (relPath.split("/").includes("node_modules")) return { ignored: true, reason: "ignored_directory" };
  return { ignored: false };
}
