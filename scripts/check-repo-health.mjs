import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { extname } from "node:path";

const generatedOutputChecks = [
  {
    name: "iOS generated build output",
    pattern: /(^|\/)(build-device-liquid|DerivedData|\.xcresult|\.xcarchive)(\/|$)/,
  },
  {
    name: "web and extension generated output",
    pattern: /(^|\/)(node_modules|dist|\.output|\.wxt)(\/|$)/,
  },
];

const sourceExtensions = new Set([
  ".cjs",
  ".java",
  ".js",
  ".jsx",
  ".kt",
  ".mjs",
  ".swift",
  ".ts",
  ".tsx",
]);

const sourceRootsPattern = /^(apps|convex|packages)\//;
const maxSourceLines = 1000;

const workingTreeFiles = execFileSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard"],
  {
    encoding: "utf8",
  },
)
  .split("\n")
  .filter(Boolean)
  .sort();

const trackedFiles = execFileSync("git", ["ls-files"], {
  encoding: "utf8",
})
  .split("\n")
  .filter(Boolean);

let failed = false;

function reportFailures(name, matches) {
  if (matches.length === 0) {
    console.log(`ok - ${name}`);
    return;
  }

  failed = true;
  console.error(`error - ${name}:`);
  for (const match of matches.slice(0, 25)) {
    console.error(`  ${match}`);
  }
  if (matches.length > 25) {
    console.error(`  ... and ${matches.length - 25} more`);
  }
}

function countLines(content) {
  if (content.length === 0) {
    return 0;
  }

  const lines = content.split("\n");
  return lines.at(-1) === "" ? lines.length - 1 : lines.length;
}

for (const check of generatedOutputChecks) {
  const matches = trackedFiles.filter((file) => check.pattern.test(file));
  reportFailures(`tracked ${check.name}`, matches);
}

const sourceFiles = workingTreeFiles.filter((file) => {
  return (
    sourceRootsPattern.test(file) &&
    sourceExtensions.has(extname(file)) &&
    existsSync(file)
  );
});

const oversizedFiles = [];
for (const file of sourceFiles) {
  const lineCount = countLines(readFileSync(file, "utf8"));
  if (lineCount > maxSourceLines) {
    oversizedFiles.push(`${file} (${lineCount} lines)`);
  }
}
reportFailures(
  `source files over ${maxSourceLines} lines`,
  oversizedFiles,
);

const scannerProtocolBoundaryViolations = [];
for (const file of sourceFiles) {
  if (file.startsWith("packages/scanner-protocol/")) {
    continue;
  }

  const content = readFileSync(file, "utf8");
  if (content.includes("scanner-protocol/src")) {
    scannerProtocolBoundaryViolations.push(file);
  }
}
reportFailures(
  "scanner protocol source imports outside the package boundary",
  scannerProtocolBoundaryViolations,
);

const sourceTextTestPattern =
  /readFileSync|source-contract anchors|backgroundSource|assert\.match\(.*Source/;
const sourceTextTestViolations = sourceFiles.filter((file) => {
  return (
    file.startsWith("packages/extension/src/domain/") &&
    file.includes(".test.") &&
    sourceTextTestPattern.test(readFileSync(file, "utf8"))
  );
});
reportFailures(
  "extension domain tests that assert production source text",
  sourceTextTestViolations,
);

const expoConfigFiles = [
  "app.json",
  "app.config.js",
  "app.config.mjs",
  "app.config.ts",
  "eas.json",
].filter((file) => existsSync(file));
reportFailures(
  "Expo or EAS configuration files",
  expoConfigFiles,
);

const packageExpoViolations = [];
for (const file of trackedFiles.filter((file) => file.endsWith("package.json"))) {
  const packageJson = JSON.parse(readFileSync(file, "utf8"));
  for (const [scriptName, scriptCommand] of Object.entries(packageJson.scripts ?? {})) {
    if (/\b(eas|expo)\b/.test(scriptCommand)) {
      packageExpoViolations.push(`${file} scripts.${scriptName}`);
    }
  }
  for (const dependencyField of ["dependencies", "devDependencies", "optionalDependencies"]) {
    for (const dependencyName of Object.keys(packageJson[dependencyField] ?? {})) {
      if (/^(expo|@expo\/|eas-cli$)/.test(dependencyName)) {
        packageExpoViolations.push(`${file} ${dependencyField}.${dependencyName}`);
      }
    }
  }
}
reportFailures("package scripts or dependencies that use Expo/EAS", packageExpoViolations);

const nestedLockfiles = workingTreeFiles.filter(
  (file) => file !== "pnpm-lock.yaml" && file.endsWith("/pnpm-lock.yaml"),
);
reportFailures("nested pnpm-lock.yaml files outside repo root", nestedLockfiles);

const workspaceYamlViolations = [];
if (existsSync("pnpm-workspace.yaml")) {
  const workspaceYaml = readFileSync("pnpm-workspace.yaml", "utf8");
  let inAllowBuilds = false;
  for (const rawLine of workspaceYaml.split("\n")) {
    if (/^allowBuilds:\s*$/.test(rawLine)) {
      inAllowBuilds = true;
      continue;
    }
    if (inAllowBuilds) {
      if (/^\S/.test(rawLine)) {
        inAllowBuilds = false;
        continue;
      }
      const match = /^\s+[^:#\s]+:\s*(.+?)\s*$/.exec(rawLine);
      if (match && match[1] !== "true" && match[1] !== "false") {
        workspaceYamlViolations.push(`pnpm-workspace.yaml: ${rawLine.trim()}`);
      }
    }
  }
}
reportFailures("non-boolean allowBuilds entries in pnpm-workspace.yaml", workspaceYamlViolations);

const apiDtsPath = "convex/_generated/api.d.ts";
const missingApiModules = [];
if (existsSync(apiDtsPath)) {
  const apiDts = readFileSync(apiDtsPath, "utf8");
  const excludedConvexFiles = new Set([
    "convex/schema.ts",
    "convex/auth.config.ts",
    "convex/import-meta.d.ts",
  ]);
  for (const file of sourceFiles) {
    if (!file.startsWith("convex/") || !file.endsWith(".ts")) continue;
    if (file.startsWith("convex/_generated/")) continue;
    if (file.endsWith(".test.ts") || file.endsWith(".testSupport.ts")) continue;
    if (excludedConvexFiles.has(file)) continue;
    const modulePath = file.slice("convex/".length, -".ts".length);
    if (!apiDts.includes(`"../${modulePath}.js"`)) {
      missingApiModules.push(file);
    }
  }
}
reportFailures("Convex modules missing from convex/_generated/api.d.ts", missingApiModules);

const convexFilterViolations = [];
const convexQueryDateNowAllowlist = new Set([
  // Ratcheted allowlist: never add new files here. Calling Date.now() inside a
  // reactive Convex query busts query caching on every ~50s Clerk token refresh.
  "convex/cloudWorkspace/batches.ts",
  "convex/cloudWorkspace/deliveries.ts",
  "convex/cloudWorkspace/devices.ts",
  "convex/cloudWorkspace/dictation.ts",
  "convex/cloudWorkspace/identity.ts",
  "convex/cloudWorkspace/photos.ts",
]);
const convexQueryDateNowViolations = [];
for (const file of sourceFiles) {
  if (!file.startsWith("convex/") || !file.endsWith(".ts")) continue;
  if (file.startsWith("convex/_generated/") || file.endsWith(".test.ts") || file.endsWith(".testSupport.ts")) continue;
  const content = readFileSync(file, "utf8");
  if (/\.filter\s*\(\s*\(?\s*\w+\s*\)?\s*=>\s*[\s\S]{0,80}?\b\w+\.(?:eq|neq|lt|lte|gt|gte|and|or|not)\s*\(/.test(content)) {
    convexFilterViolations.push(file);
  }
  if (!convexQueryDateNowAllowlist.has(file)) {
    const queryBlocks = [...content.matchAll(/(?:internalQuery|query)\(\{[\s\S]*?\n\}\);/g)];
    for (const block of queryBlocks) {
      if (/\bDate\.now\s*\(/.test(block[0])) {
        convexQueryDateNowViolations.push(file);
        break;
      }
    }
  }
}
reportFailures("unindexed Convex .filter() calls after .withIndex()", convexFilterViolations);
reportFailures("Date.now() inside Convex query handlers (breaks query caching)", convexQueryDateNowViolations);

const tsNocheckAllowlist = new Set([
  "packages/extension/entrypoints/context-menu.tsx",
  "packages/extension/entrypoints/shopify-buttons.ts",
  "packages/extension/entrypoints/upc-highlighter.ts",
]);
const tsNocheckViolations = [];
const chromeAnyViolations = [];
const breadcrumbCommentViolations = [];
const webChromeLinkViolations = [];
for (const file of sourceFiles) {
  if (file.includes("_generated/") || file.endsWith("routeTree.gen.ts")) continue;
  const content = readFileSync(file, "utf8");
  if (/^\s*\/\/\s*@ts-nocheck\b/m.test(content) && !tsNocheckAllowlist.has(file)) {
    tsNocheckViolations.push(file);
  }
  if (/declare\s+const\s+chrome\s*:\s*any\b/.test(content)) {
    chromeAnyViolations.push(file);
  }
  if (file.startsWith("packages/extension/src/") && /Source-contract breadcrumbs/.test(content)) {
    breadcrumbCommentViolations.push(file);
  }
  if (file.startsWith("apps/web/src/") && /href=["']chrome:\/\//.test(content)) {
    webChromeLinkViolations.push(file);
  }
}
reportFailures("new // @ts-nocheck files outside legacy allowlist", tsNocheckViolations);
reportFailures("declare const chrome: any overrides", chromeAnyViolations);
reportFailures("obsolete source-contract breadcrumb comments", breadcrumbCommentViolations);
reportFailures("non-navigable chrome:// href links in web routes", webChromeLinkViolations);

if (failed) {
  process.exitCode = 1;
}
