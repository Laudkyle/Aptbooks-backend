/**
 * Marks an address that is kept only for older clients. The request is served as usual;
 * the response headers name the address that replaces it.
 */
function deprecatedAlias(canonicalPath) {
  const mark = (_req, res, next) => {
    res.set("Deprecation", "true");
    res.set("Link", `<${canonicalPath}>; rel="successor-version"`);
    next();
  };
  mark.deprecatedAlias = true;
  return mark;
}

module.exports = { deprecatedAlias };
