export class CongaApiError extends Error {
  constructor(message, status = 502, details) {
    super(message);
    this.name = 'CongaApiError';
    this.status = status;
    this.details = details;
  }
}

function pick(object, ...names) {
  for (const name of names) if (object && object[name] !== undefined) return object[name];
  return undefined;
}

function parseText(text) {
  if (!text) return {};
  try { return JSON.parse(text); }
  catch { throw new CongaApiError('Conga Platform returned a non-JSON response', 502); }
}

function upstreamMessage(payload, fallback) {
  return pick(payload, 'error_description', 'ErrorDescription', 'message', 'Message', 'error', 'Error') ||
    pick(payload?.Errors?.[0], 'Message', 'message') || fallback;
}

// Filters by query (any of the item's texts), puts prefix matches first, then sorts by label and name.
function rankedMatches(items, query, limit, texts) {
  const normalizedQuery = String(query).trim().toLowerCase();
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
  const matches = items.filter((item) => !normalizedQuery || texts(item).some((text) => String(text).toLowerCase().includes(normalizedQuery)));
  matches.sort((left, right) => {
    const leftStarts = left.label.toLowerCase().startsWith(normalizedQuery) || left.name.toLowerCase().startsWith(normalizedQuery);
    const rightStarts = right.label.toLowerCase().startsWith(normalizedQuery) || right.name.toLowerCase().startsWith(normalizedQuery);
    return Number(rightStarts) - Number(leftStarts) || left.label.localeCompare(right.label) || left.name.localeCompare(right.name);
  });
  return { items: matches.slice(0, safeLimit), totalMatches: matches.length, totalScanned: items.length };
}

// Pseudo-object for product attributes (stored as Attribute records, not as schema fields).
export const ATTRIBUTE_OBJECT = Object.freeze({ name: 'Attribute', label: 'Product Attributes', description: 'Product attributes (Attribute records)', category: 'Product attributes', objectType: 'Attribute', protected: false, deprecated: false, kind: 'attribute' });

export function normalizeBearerToken(value) {
  if (typeof value !== 'string') throw new CongaApiError('Bearer token is required', 400);
  const token = value.trim().replace(/^Bearer\s+/i, '').trim();
  if (!token) throw new CongaApiError('Bearer token is required', 400);
  if (/\s/.test(token)) throw new CongaApiError('Bearer token must not contain whitespace', 400);
  if (token.length > 16_384) throw new CongaApiError('Bearer token is too large', 400);
  return token;
}

// Per-call limits. A call that exceeds its timeout fails like any other call (the scanner records it as
// skipped/partial and the rest of the scan continues). Responses are read fully into memory, so they are capped.
export const REQUEST_TIMEOUT_MS = 60_000;
export const DOWNLOAD_TIMEOUT_MS = 120_000;
export const MAX_RESPONSE_BYTES = 50 * 1024 * 1024;
export const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;

function timeoutError(error, timeoutMs) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
    return new CongaApiError(`Conga Platform did not respond within ${Math.round(timeoutMs / 1000)} seconds`, 504);
  }
  return error;
}

// Reads a response body with a byte cap (checked against Content-Length first, then while streaming).
async function readLimitedBytes(response, maxBytes, label) {
  const tooLarge = () => new CongaApiError(`Conga Platform ${label} exceeded the ${Math.round(maxBytes / 1024 / 1024)} MB limit`, 502);
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) { try { await response.body?.cancel(); } catch { /* ignore */ } throw tooLarge(); }
  if (!response.body?.getReader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw tooLarge();
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { try { await reader.cancel(); } catch { /* ignore */ } throw tooLarge(); }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let position = 0;
  for (const chunk of chunks) { out.set(chunk, position); position += chunk.byteLength; }
  return out;
}

export class CongaClient {
  constructor({ platformUrl, accessToken, userId, timeoutMs = REQUEST_TIMEOUT_MS, downloadTimeoutMs = DOWNLOAD_TIMEOUT_MS, maxResponseBytes = MAX_RESPONSE_BYTES, maxDownloadBytes = MAX_DOWNLOAD_BYTES }, fetchImpl = fetch) {
    this.platformUrl = platformUrl;
    this.accessToken = accessToken;
    this.userId = userId;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.downloadTimeoutMs = downloadTimeoutMs;
    this.maxResponseBytes = maxResponseBytes;
    this.maxDownloadBytes = maxDownloadBytes;
  }

  async request(path, query = {}, { method = 'GET', body } = {}) {
    const url = new URL(path, `${this.platformUrl}/`);
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    const headers = { Accept: 'application/json', Authorization: `Bearer ${this.accessToken}` };
    if (this.userId) headers['user-id'] = this.userId;
    const init = { method, headers, redirect: 'error', cache: 'no-store' };
    if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    init.signal = AbortSignal.timeout(this.timeoutMs);
    let response; let payload;
    try {
      response = await this.fetchImpl(url, init);
      payload = parseText(new TextDecoder().decode(await readLimitedBytes(response, this.maxResponseBytes, 'response')));
    } catch (error) { throw timeoutError(error, this.timeoutMs); }
    if (!response.ok) {
      const status = response.status === 401 || response.status === 403 ? response.status : 502;
      throw new CongaApiError(upstreamMessage(payload, `Conga Platform request failed (${response.status})`), status);
    }
    const success = pick(payload, 'Success', 'success');
    if (success === false) throw new CongaApiError(upstreamMessage(payload, 'Conga Platform reported an unsuccessful response'), 502);
    return payload;
  }

  async validateConnection() {
    await this.request('/api/metadata/v1/objects', { pageSize: 1, pageNumber: 1 });
  }

  // Org display name from /api/user-management/v1/organization/info. The response shape is not
  // documented here, so common envelope/key spellings are tried; null when none is present.
  async getOrganizationName() {
    const payload = await this.request('/api/user-management/v1/organization/info');
    const data = pick(payload, 'Data', 'data') ?? payload;
    const org = pick(data, 'Organization', 'organization') ?? data;
    for (const source of [org, data, payload]) {
      const name = pick(source, 'OrganizationName', 'organizationName', 'OrgName', 'orgName', 'DisplayName', 'displayName', 'Name', 'name');
      if (typeof name === 'string' && name.trim()) return name.trim();
    }
    return null;
  }

  async listObjects() {
    const all = [];
    const pageSize = 200;
    for (let pageNumber = 1; pageNumber <= 100; pageNumber += 1) {
      const payload = await this.request('/api/metadata/v1/objects', { pageSize, pageNumber, sortField: 'Name', sortDirection: 'Ascending' });
      const data = pick(payload, 'Data', 'data') ?? [];
      if (!Array.isArray(data)) throw new CongaApiError('Unexpected object metadata response shape', 502);
      all.push(...data.map((item) => ({
        name: pick(item, 'Name', 'name') ?? '',
        label: pick(item, 'DisplayName', 'displayName') || pick(item, 'Name', 'name') || '',
        description: pick(item, 'Description', 'description') ?? '',
        category: pick(item, 'Category', 'category') ?? '',
        objectType: pick(item, 'ObjectType', 'objectType') ?? '',
        protected: Boolean(pick(item, 'IsProtected', 'isProtected')),
        deprecated: Boolean(pick(item, 'IsDeprecated', 'isDeprecated'))
      })).filter((item) => item.name));
      // Some environments omit HasMoreRecords; a full page then means there may be more.
      const explicitHasMore = pick(payload, 'HasMoreRecords', 'hasMoreRecords');
      const hasMore = explicitHasMore === undefined ? data.length >= pageSize : Boolean(explicitHasMore);
      if (!hasMore || data.length === 0) break;
      if (pageNumber === 100) throw new CongaApiError('Object metadata exceeded the 100-page safety limit', 502);
    }
    return all;
  }

  async searchObjects(query = '', limit = 50) {
    const normalizedQuery = query.trim().toLowerCase();
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const objects = await this.listObjects();
    const matches = objects.filter((item) => !normalizedQuery ||
      item.name.toLowerCase().includes(normalizedQuery) ||
      item.label.toLowerCase().includes(normalizedQuery));
    matches.sort((left, right) => {
      const leftStarts = left.label.toLowerCase().startsWith(normalizedQuery) || left.name.toLowerCase().startsWith(normalizedQuery);
      const rightStarts = right.label.toLowerCase().startsWith(normalizedQuery) || right.name.toLowerCase().startsWith(normalizedQuery);
      return Number(rightStarts) - Number(leftStarts) || left.label.localeCompare(right.label) || left.name.localeCompare(right.name);
    });
    // Product attributes are offered as their own entry, first, when the query fits it.
    const attributeEntry = 'product attributes'.includes(normalizedQuery) || normalizedQuery.includes('attribute');
    const items = attributeEntry ? [ATTRIBUTE_OBJECT, ...matches] : matches;
    return { items: items.slice(0, safeLimit), totalMatches: items.length, totalScanned: objects.length };
  }

  async getObjectFields(objectName) {
    if (typeof objectName !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,199}$/.test(objectName)) throw new CongaApiError('Object name is invalid', 400);
    const payload = await this.request(`/api/schema/v1/objects/${encodeURIComponent(objectName)}`);
    const object = pick(payload, 'Data', 'data');
    if (!object || typeof object !== 'object') throw new CongaApiError('Unexpected object schema response shape', 502);
    const metadata = pick(object, 'FieldMetadata', 'fieldMetadata') ?? [];
    if (!Array.isArray(metadata)) throw new CongaApiError('Unexpected field metadata response shape', 502);
    return metadata.map((field) => ({
      id: pick(field, 'Id', 'id') ?? null,
      name: pick(field, 'FieldName', 'fieldName') ?? '',
      label: pick(field, 'DisplayName', 'displayName') || pick(field, 'FieldName', 'fieldName') || '',
      description: pick(field, 'Description', 'description') ?? '',
      type: pick(field, 'DataType', 'dataType') ?? 'Unknown',
      required: Boolean(pick(field, 'IsRequired', 'isRequired')),
      protected: Boolean(pick(field, 'IsProtected', 'isProtected')),
      deprecated: Boolean(pick(field, 'IsDeprecated', 'isDeprecated')),
      calculated: Boolean(pick(field, 'IsCalculated', 'isCalculated')),
      internal: Boolean(pick(field, 'IsInternalField', 'isInternalField')),
      readAccess: pick(field, 'ReadAccess', 'readAccess') ?? null,
      writeAccess: pick(field, 'WriteAccess', 'writeAccess') ?? null,
      lookupObjectName: pick(field, 'LookupObjectName', 'lookupObjectName') ?? null,
      expression: pick(field, 'Expression', 'expression') ?? null,
      expressionDependencies: pick(field, 'ExpressionDependency', 'expressionDependency') ?? []
    })).filter((field) => field.name);
  }

  async searchFields(objectName, query = '', limit = 50) {
    const normalizedQuery = query.trim().toLowerCase();
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const fields = await this.getObjectFields(objectName);
    const matches = fields.filter((item) => !normalizedQuery ||
      item.name.toLowerCase().includes(normalizedQuery) ||
      item.label.toLowerCase().includes(normalizedQuery) ||
      item.type.toLowerCase().includes(normalizedQuery));
    matches.sort((left, right) => {
      const leftStarts = left.label.toLowerCase().startsWith(normalizedQuery) || left.name.toLowerCase().startsWith(normalizedQuery);
      const rightStarts = right.label.toLowerCase().startsWith(normalizedQuery) || right.name.toLowerCase().startsWith(normalizedQuery);
      return Number(rightStarts) - Number(leftStarts) || left.label.localeCompare(right.label) || left.name.localeCompare(right.name);
    });
    return { items: matches.slice(0, safeLimit), totalMatches: matches.length, totalScanned: fields.length };
  }

  async getFieldDependencies(objectName, fieldName) {
    if (typeof objectName !== 'string' || typeof fieldName !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,199}$/.test(objectName) || !/^[A-Za-z][A-Za-z0-9_]{0,199}$/.test(fieldName)) {
      throw new CongaApiError('Object or field name is invalid', 400);
    }
    const payload = await this.request(`/api/metadata/v1/objects/${encodeURIComponent(objectName)}/fields/${encodeURIComponent(fieldName)}/dependency-fields`);
    return pick(payload, 'Data', 'data') ?? [];
  }

  async listWorkflowDefinitions() {
    const all = [];
    const limit = 200;
    for (let page = 0; page < 100; page += 1) {
      const payload = await this.request('/api/workflow/v1/query/WorkflowDefinition', { IncludeTotalCount: true }, {
        method: 'POST',
        body: {
          ObjectName: 'WorkflowDefinition',
          Criteria: 'IsLatest=true',
          Skip: page * limit,
          Limit: limit,
          Select: ['Id', 'DefinitionId', 'Name', 'DisplayName'],
          Sort: { FieldName: 'Name', OrderBy: 'Ascending' }
        }
      });
      const data = Array.isArray(payload) ? payload : pick(payload, 'Data', 'data', 'Records', 'records', 'Items', 'items') ?? [];
      if (!Array.isArray(data)) throw new CongaApiError('Unexpected workflow query response shape', 502);
      all.push(...data);
      const total = Array.isArray(payload) ? undefined : pick(payload, 'TotalCount', 'totalCount');
      if (data.length < limit || (typeof total === 'number' && all.length >= total)) break;
      if (page === 99) throw new CongaApiError('Workflow definitions exceeded the 100-page safety limit', 502);
    }
    return all;
  }

  async getWorkflowDefinition(definitionId) {
    if (typeof definitionId !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(definitionId)) throw new CongaApiError('Workflow definition id is invalid', 400);
    const payload = await this.request(`/api/workflow/v1/workflow-definitions/${encodeURIComponent(definitionId)}/Latest`);
    const definition = pick(payload, 'Data', 'data') ?? payload;
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) throw new CongaApiError('Unexpected workflow definition response shape', 502);
    return definition;
  }

  // POST /api/search/v1/objects/{objectName}/query — every record of a data object (bare-array response).
  // Sorted by Id (unique) so Skip paging cannot repeat or miss rows that share a ModifiedDate; Skip advances
  // by the rows actually returned, and rows are de-duplicated by Id as a safety net.
  async queryAllRecords(objectName, select, label) {
    const all = [];
    const seen = new Set();
    const limit = 100;
    let skip = 0;
    for (let page = 0; page < 200; page += 1) {
      const payload = await this.request(`/api/search/v1/objects/${encodeURIComponent(objectName)}/query`, { includeTotalCount: true }, {
        method: 'POST',
        body: { ObjectName: objectName, Criteria: '', Select: select, Skip: skip, Limit: limit, Sort: { FieldName: 'Id', OrderBy: 'Ascending' } }
      });
      const data = Array.isArray(payload) ? payload : pick(payload, 'Data', 'data', 'Records', 'records', 'Items', 'items') ?? [];
      if (!Array.isArray(data)) throw new CongaApiError(`Unexpected ${label} query response shape`, 502);
      skip += data.length;
      for (const row of data) {
        const id = pick(row, 'Id', 'id');
        if (!id || seen.has(id)) continue;
        seen.add(id); all.push(row);
      }
      const total = Array.isArray(payload) ? undefined : pick(payload, 'TotalCount', 'totalCount');
      if (data.length === 0 || (typeof total === 'number' ? skip >= total : data.length < limit)) break;
      if (page === 199) throw new CongaApiError(`${label[0].toUpperCase()}${label.slice(1)}s exceeded the 200-page safety limit`, 502);
    }
    return all;
  }

  // Every CPQ Field Expression (active and inactive). Only Id and Name: the rest comes from the detail call.
  async listFieldExpressions() {
    return this.queryAllRecords('FieldExpression', ['Id', 'Name'], 'field expression');
  }

  // Every CPQ Constraint Rule (active and inactive): Id, Name, Type, IsActive. Conditions and actions are read per rule.
  async listConstraintRules() {
    return this.queryAllRecords('ConstraintRule', ['Id', 'Name', 'Type', 'IsActive'], 'constraint rule');
  }

  // Every Attribute-Based Constraint Rule (active and inactive): Id, Name, RuleType, IsActive. Entries are read per rule.
  async listAttributeConstraintRules() {
    return this.queryAllRecords('AttributeConstraintRule', ['Id', 'Name', 'RuleType', 'IsActive'], 'attribute-based constraint rule');
  }

  // GET /api/revenue-admin/v1/attribute-constraint-rules/{id}/entries — bare array of entries (ConditionAttributes, TargetFields).
  async getAttributeConstraintRuleEntries(ruleId) {
    CongaClient.assertRecordId(ruleId, 'Attribute-based constraint rule');
    return this.listPayload(await this.request(`/api/revenue-admin/v1/attribute-constraint-rules/${encodeURIComponent(ruleId)}/entries`), 'attribute-based constraint rule entry');
  }

  static assertRecordId(id, label) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(id)) throw new CongaApiError(`${label} id is invalid`, 400);
  }

  // GET /api/revenue-admin/v1/constraint-rules/{id}/conditions?sort=asc(Sequence) — bare array of conditions.
  async getConstraintRuleConditions(ruleId) {
    CongaClient.assertRecordId(ruleId, 'Constraint rule');
    return this.listPayload(await this.request(`/api/revenue-admin/v1/constraint-rules/${encodeURIComponent(ruleId)}/conditions`, { sort: 'asc(Sequence)' }), 'constraint rule condition');
  }

  // GET /api/revenue-admin/v1/constraint-rules/{id}/actions — bare array of actions.
  async getConstraintRuleActions(ruleId) {
    CongaClient.assertRecordId(ruleId, 'Constraint rule');
    return this.listPayload(await this.request(`/api/revenue-admin/v1/constraint-rules/${encodeURIComponent(ruleId)}/actions`), 'constraint rule action');
  }

  listPayload(payload, label) {
    const data = Array.isArray(payload) ? payload : pick(payload, 'Data', 'data') ?? [];
    if (!Array.isArray(data)) throw new CongaApiError(`Unexpected ${label} response shape`, 502);
    return data;
  }

  // Product attributes are data records of the Attribute object, not schema fields. Shaped like fields
  // (name = API name, label = DisplayName, type) so the picker and scan treat them the same way.
  async listAttributes() {
    const rows = await this.queryAllRecords('Attribute', ['Id', 'Name', 'DisplayName', 'Type'], 'attribute');
    return rows.map((row) => ({
      id: pick(row, 'Id', 'id') ?? null,
      name: pick(row, 'Name', 'name') ?? '',
      label: pick(row, 'DisplayName', 'displayName') || pick(row, 'Name', 'name') || '',
      type: pick(row, 'Type', 'type') ?? 'Unknown',
      kind: 'attribute'
    })).filter((item) => item.name);
  }

  async searchAttributes(query = '', limit = 50) {
    const attributes = await this.listAttributes();
    return rankedMatches(attributes, query, limit, (item) => [item.name, item.label, item.type]);
  }

  // GET /api/revenue-admin/v1/field-expressions/{id} — one Field Expression with its filter and value expressions.
  async getFieldExpression(expressionId) {
    if (typeof expressionId !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(expressionId)) throw new CongaApiError('Field expression id is invalid', 400);
    const payload = await this.request(`/api/revenue-admin/v1/field-expressions/${encodeURIComponent(expressionId)}`);
    const definition = pick(payload, 'Data', 'data') ?? payload;
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) throw new CongaApiError('Unexpected field expression response shape', 502);
    return definition;
  }

  async listServiceHooks() {
    const all = [];
    const pageSize = 200;
    for (let pageNumber = 1; pageNumber <= 100; pageNumber += 1) {
      const payload = await this.request('/api/extensibility/v1/servicehooks/rules', {
        pageSize, pageNumber, sortField: 'Name', sortDirection: 'Ascending'
      });
      const data = pick(payload, 'Data', 'data') ?? [];
      if (!Array.isArray(data)) throw new CongaApiError('Unexpected Service Hooks response shape', 502);
      all.push(...data);
      const explicitHasMore = pick(payload, 'HasMoreRecords', 'hasMoreRecords');
      if (explicitHasMore === false || data.length < pageSize || data.length === 0) break;
      if (pageNumber === 100) throw new CongaApiError('Service Hooks exceeded the 100-page safety limit', 502);
    }
    return all;
  }

  // Raw (non-JSON) GET, used for custom code project ZIP downloads. Same headers and redirect policy as request().
  async requestBinary(path) {
    const url = new URL(path, `${this.platformUrl}/`);
    const headers = { Accept: 'application/octet-stream, application/zip, application/json' };
    headers.Authorization = ['Bearer', this.accessToken].join(' ');
    if (this.userId) headers['user-id'] = this.userId;
    let response; let bytes;
    try {
      response = await this.fetchImpl(url, { method: 'GET', headers, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(this.downloadTimeoutMs) });
      bytes = await readLimitedBytes(response, this.maxDownloadBytes, 'download');
    } catch (error) { throw timeoutError(error, this.downloadTimeoutMs); }
    if (!response.ok) {
      let payload = {};
      try { payload = JSON.parse(new TextDecoder().decode(bytes)); } catch { /* not JSON */ }
      const status = response.status === 401 || response.status === 403 ? response.status : 502;
      throw new CongaApiError(upstreamMessage(payload, `Conga Platform request failed (${response.status})`), status);
    }
    return bytes;
  }

  // GET /api/extensibility/v1/customcode — every custom code project (CSharpProjectInfo). Documents may be omitted here.
  async listCustomCodeProjects() {
    const payload = await this.request('/api/extensibility/v1/customcode');
    const data = Array.isArray(payload) ? payload : pick(payload, 'Data', 'data') ?? [];
    if (!Array.isArray(data)) throw new CongaApiError('Unexpected custom code list response shape', 502);
    return data;
  }

  static assertProjectName(projectName) {
    if (typeof projectName !== 'string' || !/^[A-Za-z0-9_.\- ]{1,200}$/.test(projectName)) throw new CongaApiError('Custom code project name is invalid', 400);
  }

  // GET /api/extensibility/v1/customcode/{name} — one project including Documents[{ Name, FilePath, SourceCode }].
  async getCustomCodeProject(projectName) {
    CongaClient.assertProjectName(projectName);
    const payload = await this.request(`/api/extensibility/v1/customcode/${encodeURIComponent(projectName)}`);
    const data = pick(payload, 'Data', 'data') ?? payload;
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new CongaApiError('Unexpected custom code project response shape', 502);
    return data;
  }

  // GET /api/extensibility/v1/customcode/{projectName}/download — the project as a ZIP (fallback when Documents is empty).
  async downloadCustomCodeProject(projectName) {
    CongaClient.assertProjectName(projectName);
    return this.requestBinary(`/api/extensibility/v1/customcode/${encodeURIComponent(projectName)}/download`);
  }

  // GET /api/extensibility/v1/callbacks/modules — callback module names ({ Success, Data: ['Revenue', 'Approvals', 'Contracts'] }).
  async listCallbackModules() {
    const payload = await this.request('/api/extensibility/v1/callbacks/modules');
    const data = Array.isArray(payload) ? payload : pick(payload, 'Data', 'data') ?? [];
    if (!Array.isArray(data)) throw new CongaApiError('Unexpected callback module response shape', 502);
    return [...new Set(data.filter((name) => typeof name === 'string' && /^[A-Za-z0-9_.-]{1,100}$/.test(name)))];
  }

  // GET /api/extensibility/v1/callbacks/modules/{module} — that module's callback contracts and the project/class mapped to each
  // ({ Success, Data: [{ CallbackName, CallbackShortName, CallbackDisplayName, CallbackCategoryName, CustomCodeMapping: { ProjectName, ClassName } }] }).
  async listModuleCallbacks(moduleName) {
    if (typeof moduleName !== 'string' || !/^[A-Za-z0-9_.-]{1,100}$/.test(moduleName)) throw new CongaApiError('Callback module name is invalid', 400);
    const payload = await this.request(`/api/extensibility/v1/callbacks/modules/${encodeURIComponent(moduleName)}`);
    const data = Array.isArray(payload) ? payload : pick(payload, 'Data', 'data') ?? [];
    if (!Array.isArray(data)) throw new CongaApiError(`Unexpected ${moduleName} callback response shape`, 502);
    return data;
  }

  // Callback contracts of every module. A module that cannot be read is reported in failedModules; the rest still load.
  async listCallbackContracts() {
    const modules = await this.listCallbackModules();
    const settled = await Promise.allSettled(modules.map((name) => this.listModuleCallbacks(name)));
    const contracts = []; const failedModules = [];
    settled.forEach((result, index) => {
      if (result.status === 'fulfilled') contracts.push(...result.value.map((item) => ({ ModuleName: modules[index], ...item })));
      else failedModules.push(`${modules[index]} (${result.reason?.message ?? 'failed'})`);
    });
    return { contracts, modules, failedModules };
  }

  // GET /api/extensibility/v1/customcode/api-resource and .../{name}/uri-entries — Custom API routes mapped to project methods.
  async listCustomApiRoutes() {
    const payload = await this.request('/api/extensibility/v1/customcode/api-resource');
    const resources = Array.isArray(payload) ? payload : pick(payload, 'Data', 'data') ?? [];
    if (!Array.isArray(resources)) throw new CongaApiError('Unexpected API resource response shape', 502);
    const routes = [];
    for (const resource of resources) {
      const name = pick(resource, 'Name', 'name', 'ResourceName');
      if (typeof name !== 'string' || !name) continue;
      const entriesPayload = await this.request(`/api/extensibility/v1/customcode/api-resource/${encodeURIComponent(name)}/uri-entries`);
      const data = pick(entriesPayload, 'Data', 'data') ?? {};
      const entries = Array.isArray(data) ? data : pick(data, 'RouteEntries', 'routeEntries') ?? [];
      for (const entry of Array.isArray(entries) ? entries : []) routes.push({ resourceName: name, defaultVerb: pick(data, 'HttpVerb', 'httpVerb') ?? null, ...entry });
    }
    return routes;
  }
}
