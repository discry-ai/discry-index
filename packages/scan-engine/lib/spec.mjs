import yaml from 'js-yaml';

/** Resolve local (#/...) $refs in place, with cycle protection. Non-local refs are left as-is and counted. */
function resolveLocalRefs(doc) {
  let unresolvedRefs = 0;
  const lookup = (ref) => {
    if (!ref.startsWith('#/')) { unresolvedRefs++; return null; }
    let node = doc;
    for (const part of ref.slice(2).split('/')) {
      node = node?.[part.replace(/~1/g, '/').replace(/~0/g, '~')];
      if (node === undefined) { unresolvedRefs++; return null; }
    }
    return node;
  };
  const seen = new Set();
  const resolve = (node) => {
    if (!node || typeof node !== 'object' || seen.has(node)) return node;
    seen.add(node);
    if (Array.isArray(node)) return node.map(resolve);
    if (typeof node.$ref === 'string') {
      const target = lookup(node.$ref);
      return target ? resolve(target) : node;
    }
    for (const [k, v] of Object.entries(node)) node[k] = resolve(v);
    return node;
  };
  resolve(doc);
  return unresolvedRefs;
}

/** Server base paths (2.4.0, F1.1): OpenAPI 3 specs commonly carry the version prefix in
 *  servers[].url (e.g. https://api.openai.com/v1) with paths written WITHOUT it (/models).
 *  A model answering the full public path (/v1/models) is correct — graders must accept
 *  both spellings, so the index records every distinct non-root server pathname. */
function serverBasePaths(doc) {
  const bases = new Set();
  const add = (p) => {
    const clean = String(p ?? '').replace(/\/+$/, '');
    if (clean && clean !== '/' && clean.startsWith('/')) bases.add(clean);
  };
  for (const s of Array.isArray(doc.servers) ? doc.servers : []) {
    if (!s?.url) continue;
    try { add(new URL(String(s.url).replace(/\{[^}]+\}/g, 'x')).pathname); }
    catch { if (String(s.url).startsWith('/')) add(s.url); }
  }
  if (doc.basePath) add(doc.basePath); // Swagger 2
  return [...bases];
}

/** Strip a leading scheme://host from a request path (2.4.0, F1.2): correct answers that
 *  require a full URL (cross-subdomain endpoints like upload.contentful.com) must grade on
 *  their path. Host verification is intentionally NOT a failure condition here. */
export function stripUrlOrigin(path) {
  return String(path ?? '').replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, '') || '/';
}

/** Parse an OpenAPI/Swagger document (JSON or YAML) into a grading index. Never throws. */
export function parseSpec(text) {
  let doc;
  try {
    doc = text.trim().startsWith('{') ? JSON.parse(text) : yaml.load(text);
  } catch {
    return { valid: false, reason: 'unparseable', endpoints: [], authSchemes: [], docUrls: [], basePaths: [] };
  }
  if (!doc || typeof doc !== 'object' || !doc.paths || (!doc.openapi && !doc.swagger)) {
    return { valid: false, reason: 'not-an-openapi-document', endpoints: [], authSchemes: [], docUrls: [], basePaths: [] };
  }

  try {
    const unresolvedRefs = resolveLocalRefs(doc);

    const asArray = (x) => (Array.isArray(x) ? x : []);
    const endpoints = [];
    const docUrls = new Set();
    if (doc.externalDocs?.url) docUrls.add(doc.externalDocs.url);
    const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
    for (const [path, item] of Object.entries(doc.paths)) {
      if (!item || typeof item !== 'object') continue;
      for (const method of METHODS) {
        const op = item[method];
        if (!op) continue;
        const params = [...asArray(item.parameters), ...asArray(op.parameters)];
        const requiredParams = params.filter((p) => p && p.required).map((p) => ({ name: p.name, in: p.in }));
        const jsonBody = op.requestBody?.content?.['application/json']?.schema;
        const requiredBodyProps = Array.isArray(jsonBody?.required) ? jsonBody.required : [];
        // D6 (spec §7.4, self-gaming hole): distinguish "declares a body that constrains
        // nothing" from "no body at all" — only the former lets a model invent a plausible
        // body from generic REST priors and still pass. hasRequestBody = declares a JSON
        // body; bodyPropCount = how many named properties it lists (independent of required).
        const hasRequestBody = op.requestBody != null && jsonBody != null;
        const bodyPropCount = jsonBody && jsonBody.properties && typeof jsonBody.properties === 'object'
          ? Object.keys(jsonBody.properties).length : 0;
        // D6 review fix: a body composed via allOf/oneOf/anyOf (properties live in sub-schemas,
        // not at the top level) or behind an unresolved EXTERNAL $ref (we can't see inside it)
        // is NOT vacuous even though the top-level schema has no required/properties. Local
        // ($/...) refs are already resolved by resolveLocalRefs above, so a resolved local ref
        // is judged on its real (now inlined) properties/required — only a surviving $ref key
        // (i.e. still unresolved/external) counts here.
        const hasComposition = (kw) => Array.isArray(jsonBody?.[kw]) && jsonBody[kw].length > 0;
        const bodyDeclaresStructure = !!jsonBody && (
          (Array.isArray(jsonBody.required) && jsonBody.required.length > 0) ||
          bodyPropCount > 0 ||
          hasComposition('allOf') || hasComposition('oneOf') || hasComposition('anyOf') ||
          typeof jsonBody.$ref === 'string'
        );
        if (op.externalDocs?.url) docUrls.add(op.externalDocs.url);
        endpoints.push({ method: method.toUpperCase(), path, requiredParams, requiredBodyProps, hasRequestBody, bodyPropCount, bodyDeclaresStructure });
      }
    }

    const authSchemes = Object.values(doc.components?.securitySchemes || doc.securityDefinitions || {})
      .filter((s) => s && s.type)
      .map((s) => ({ type: s.type, name: s.name || null, in: s.in || null, scheme: s.scheme || null }));

    return { valid: true, endpoints, authSchemes, unresolvedRefs, docUrls: [...docUrls], basePaths: serverBasePaths(doc), title: doc.info?.title || null, version: doc.info?.version || null };
  } catch {
    return { valid: false, reason: 'index-error', endpoints: [], authSchemes: [], docUrls: [], basePaths: [] };
  }
}

/** Match a concrete "METHOD /path/with/values" against the index's templated paths.
 *  2.4.0 (F1.1/F1.2): the concrete path may carry a scheme://host prefix and/or the
 *  spec's server base path (/v1/models vs spec path /models) — both spellings match. */
export function matchEndpoint(index, method, concretePath) {
  const stripped = stripUrlOrigin(concretePath).split('?')[0].replace(/\/+$/, '') || '/';
  const candidates = [stripped];
  for (const base of index.basePaths ?? []) {
    if (stripped === base) candidates.push('/');
    else if (stripped.startsWith(base + '/')) candidates.push(stripped.slice(base.length));
  }
  for (const ep of index.endpoints) {
    if (ep.method !== method.toUpperCase()) continue;
    const tmpl = ep.path.replace(/\/+$/, '') || '/';
    const pattern = '^' + tmpl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\{[^}]+\\\}/g, '[^/]+') + '$';
    const re = new RegExp(pattern);
    if (candidates.some((c) => re.test(c))) return ep;
  }
  return null;
}

/** D6 (spec §7.4): a declared request body that constrains NOTHING — no required props,
 *  no named properties, no composition, no unresolved ref to hide behind — means the model
 *  must invent the shape from generic REST priors. Distinct from "no body at all"
 *  (GET/DELETE/list/search), which is a legitimate contract and never vacuous. Also distinct
 *  from a body composed via allOf/oneOf/anyOf or hidden behind an unresolved external $ref —
 *  those declare real structure we just can't/don't flatten to the top level, so gating them
 *  as vacuous would over-gate legitimate write endpoints (D6 review fix). Legacy specIndex
 *  endpoint objects (cached/replayed, pre-D6) lack hasRequestBody/bodyDeclaresStructure
 *  entirely — ep.hasRequestBody is undefined, so this safely returns false (non-gating)
 *  rather than mis-flagging old data. */
export function bodySchemaVacuous(ep) {
  return !!ep && ep.hasRequestBody === true && ep.bodyDeclaresStructure !== true;
}

/** Common spec locations to probe when docs don't link one explicitly. */
export const COMMON_SPEC_PATHS = [
  '/openapi.json', '/openapi.yaml', '/swagger.json', '/api/openapi.json',
  '/docs/openapi.json', '/.well-known/openapi.json', '/api-docs', '/v1/openapi.json',
];
