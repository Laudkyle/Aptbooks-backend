/**
 * Completes openapi.yaml from the routes the app really has.
 *
 *   npm run docs:openapi
 *
 * The part of the file above the marker is written by hand and is never changed.
 * Everything below it is replaced on each run.
 */
const fs = require("node:fs");
const path = require("node:path");
const YAML = require("yamljs");
const { listRoutes, toOpenApiPath, pathShape } = require("./routeInventory");

const SPEC_PATH = path.resolve(__dirname, "../../openapi.yaml");
const MARKER = "  # ---- Generated from the routes by `npm run docs:openapi`. Do not edit below this line. ----";

const words = (text) => text.replace(/[-_]/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2");
const title = (text) => words(text).replace(/\b\w/g, (letter) => letter.toUpperCase());

function tagFor(routePath) {
  const [first, second = first] = routePath.split("/").filter((part) => part && !part.startsWith("{"));
  return title(["core", "modules", "reporting", "compliance", "utilities", "workflow"].includes(first) ? second : first || "System");
}

function operationLines({ method, path: routePath, permissions, deprecated }) {
  const params = [...routePath.matchAll(/\{(\w+)\}/g)].map((match) => match[1]);
  const lines = [
    `    ${method}:`,
    `      tags: [${JSON.stringify(tagFor(routePath))}]`,
    `      summary: ${JSON.stringify(`${method.toUpperCase()} ${routePath}`)}`,
  ];
  if (permissions.length) lines.push(`      description: ${JSON.stringify(`Permission: ${permissions.map((codes) => codes.join(" or ")).join(", and ")}`)}`);
  if (deprecated) lines.push("      deprecated: true");
  if (params.length) {
    lines.push("      parameters:");
    for (const name of params) lines.push(`        - { in: path, name: ${name}, required: true, schema: { type: string } }`);
  }
  lines.push("      responses:", '        "200": { description: OK }');
  return lines;
}

function generate(app) {
  const current = fs.readFileSync(SPEC_PATH, "utf8");
  const eol = current.includes("\r\n") ? "\r\n" : "\n";
  const handWritten = current.replace(/\r\n/g, "\n").split(MARKER)[0].trimEnd();
  const documented = new Set();
  for (const [routePath, operations] of Object.entries(YAML.parse(handWritten).paths)) {
    for (const method of Object.keys(operations)) documented.add(`${method} ${pathShape(routePath)}`);
  }
  const handWrittenPaths = new Set(Object.keys(YAML.parse(handWritten).paths));

  const byPath = new Map();
  for (const route of listRoutes(app)) {
    const routePath = toOpenApiPath(route.path);
    if (documented.has(`${route.method} ${pathShape(routePath)}`)) continue;
    // A path key may appear only once in the file, so extra methods on a hand-written
    // path get a trailing slash; Express treats both forms as the same address.
    const key = handWrittenPaths.has(routePath) ? `${routePath}/` : routePath;
    if (!byPath.has(key)) byPath.set(key, []);
    byPath.get(key).push({ ...route, path: routePath });
  }

  const lines = [...byPath.keys()].sort().flatMap((key) => ["", `  ${key}:`, ...byPath.get(key).flatMap(operationLines)]);
  const next = [handWritten, "", MARKER, ...lines, ""].join("\n").replace(/\n/g, eol);
  fs.writeFileSync(SPEC_PATH, next);
  return byPath.size;
}

if (require.main === module) {
  const app = require("../app");
  process.stdout.write(`openapi.yaml updated: ${generate(app)} paths generated from the routes.\n`);
  process.exit(0);
}

module.exports = { generate, MARKER };
