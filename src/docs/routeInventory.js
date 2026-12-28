/**
 * Lists every address the Express app answers, read from the mounted routers.
 * Used to keep openapi.yaml complete.
 */
function mountPath(layer) {
  if (layer.regexp.fast_slash) return "";
  const keys = [...(layer.keys || [])];
  return layer.regexp.source
    .replace(/^\^/, "")
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, "")
    .replace(/\\\/\?\$$/, "")
    .replace(/\(\?:\\?\/?\(\[\^\\?\/\]\+\?\)\)|\(\?:\(\[\^\\?\/\]\+\?\)\)/g, () => `/:${keys.shift()?.name || "param"}`)
    .replace(/\\\//g, "/")
    .replace(/\\(.)/g, "$1");
}

const joinPath = (...parts) => parts.join("/").replace(/\/+/g, "/").replace(/(.)\/$/, "$1");

function collect(stack, base, inherited, out) {
  const permissions = [...inherited];
  let deprecated = inherited.deprecated || false;
  for (const layer of stack) {
    if (layer.route) {
      for (const path of [].concat(layer.route.path)) {
        if (typeof path !== "string" || path.includes("*")) continue;
        for (const method of Object.keys(layer.route.methods).filter((name) => name !== "_all")) {
          const own = layer.route.stack.map((item) => item.handle.permissionCodes).filter(Boolean);
          out.push({ method, path: joinPath(base, path), permissions: [...permissions, ...own], deprecated });
        }
      }
    } else if (layer.handle?.stack) {
      const next = [...permissions];
      next.deprecated = deprecated;
      collect(layer.handle.stack, joinPath(base, mountPath(layer)), next, out);
      deprecated = inherited.deprecated || false;
    } else if (layer.handle?.permissionCodes) {
      permissions.push(layer.handle.permissionCodes);
    } else if (layer.handle?.deprecatedAlias) {
      deprecated = true; // applies to the router mounted on the same line
    }
  }
  return out;
}

function listRoutes(app) {
  const routes = collect(app._router.stack, "", [], []);
  return routes.filter((route, index) => routes.findIndex((other) => other.method === route.method && other.path === route.path) === index);
}

const toOpenApiPath = (path) => path.replace(/:(\w+)(\([^)]*\))?\??/g, "{$1}");
// {id} and {invoiceId} name the same address.
const pathShape = (path) => path.replace(/\{\w+\}/g, "{}");

module.exports = { listRoutes, toOpenApiPath, pathShape };
