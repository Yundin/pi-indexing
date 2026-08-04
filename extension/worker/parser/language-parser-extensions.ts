// Extension list for tree-sitter indexed files, adapted from Kilo Code (MIT).
export const extensions = [
  // Shell and build systems
  "bash",
  "bazel",
  "bzl",
  "build",
  "gradle",
  "ninja",
  "sh",
  "zsh",

  // Web and frontend
  "css",
  "ejs",
  "erb",
  "htm",
  "html",
  "js",
  "jsx",
  "ts",
  "tsx",
  "vue",

  // Native and systems languages
  "c",
  "cpp",
  "cs",
  "go",
  "h",
  "hpp",
  "m",
  "mm",
  "rs",
  "swift",
  "zig",

  // JVM and BEAM languages
  "ex",
  "exs",
  "java",
  "kt",
  "kts",
  "scala",

  // Scripting and application languages
  "dart",
  "el",
  "elm",
  "lua",
  "php",
  "py",
  "r",
  "rb",
  "vb",

  // Functional and specialized languages
  "ml",
  "mli",
  "ql",
  "rdl",
  "res",
  "resi",
  "sol",
  "tla",

  // Data and documentation
  "json",
  "markdown",
  "md",
  "rst",
  "sql",
  "toml",
  "yaml",
  "yml",
].map((e) => `.${e}`)
