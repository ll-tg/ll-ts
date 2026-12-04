export const DEFAULT_SCHEMA_URL =
  "https://raw.githubusercontent.com/ll-tg/api/main/api.min.json";
export type ApiParameter = {
  name: string;
  required: boolean;
  types: readonly string[];
};
export type ApiMethod = {
  name: string;
  parameters: readonly ApiParameter[];
  returns?: readonly string[];
};
export type ApiTypeDescriptor = {
  name: string;
  fields: readonly ApiParameter[] | null;
  subtypes: readonly string[];
};
export type MethodDescriptor = {
  name: string;
  parameters: Set<string>;
  required: Set<string>;
  types: Map<string, readonly string[]>;
};
export type ApiSchema = {
  version: string;
  methods: Record<string, unknown>;
  types?: Record<string, unknown>;
};
export type SchemaFetchOptions = {
  timeoutMs?: number;
  maxBytes?: number;
  fetcher?: typeof fetch;
};

// CLI entrypoints install the validated remote catalog before importing user
// modules or parsing shorthand routes. There is deliberately no bundled API
// snapshot: the authoritative catalog is fetched at runtime.
let activeApiMethods: readonly ApiMethod[] = [];
let activeApiTypes: ReadonlyMap<string, ApiTypeDescriptor> = new Map();

export function installApiSchema(schema: ApiSchema): readonly ApiMethod[] {
  validateSchema(schema);
  activeApiMethods = schemaMethods(schema);
  activeApiTypes = schemaTypes(schema);
  return activeApiMethods;
}

export function currentApiMethods(): readonly ApiMethod[] {
  return activeApiMethods;
}
export function currentApiTypes(): ReadonlyMap<string, ApiTypeDescriptor> {
  return activeApiTypes;
}
const MAX_SCHEMA_BYTES = 16 * 1024 * 1024;
const MAX_METHODS = 2_000;
const MAX_TYPES = 10_000;
const MAX_FIELDS_PER_METHOD = 512;
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]*$/;

/** Fetch, bound and validate the authoritative schema entirely in memory. */
export async function fetchSchema(
  url = DEFAULT_SCHEMA_URL,
  options: SchemaFetchOptions = {},
): Promise<ApiSchema> {
  const parsed = new URL(url);
  if (
    parsed.protocol !== "https:" &&
    !(
      parsed.protocol === "http:" &&
      ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname)
    )
  )
    throw new Error(
      "schema URL must use HTTPS (HTTP is allowed only for localhost tests)",
    );
  const timeout = options.timeoutMs ?? 20_000;
  const maxBytes = options.maxBytes ?? MAX_SCHEMA_BYTES;
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 120_000)
    throw new RangeError("schema timeoutMs must be from 1 through 120000");
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes <= 0 ||
    maxBytes > MAX_SCHEMA_BYTES
  )
    throw new RangeError(
      `schema maxBytes must be from 1 through ${MAX_SCHEMA_BYTES}`,
    );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await (options.fetcher ?? fetch)(url, {
      headers: { accept: "application/json", "user-agent": "ll-ts" },
      signal: controller.signal,
      redirect: "error",
    });
    if (!response.ok) throw new Error(`schema HTTP ${response.status}`);
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes)
      throw new Error(`schema exceeds ${maxBytes} bytes`);
    if (!response.body) throw new Error("schema response has no body");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new Error(`schema exceeds ${maxBytes} bytes`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      );
    } catch (error) {
      throw new Error(`invalid schema JSON: ${String(error)}`);
    }
    validateSchema(decoded);
    return decoded;
  } catch (error) {
    if (controller.signal.aborted)
      throw new Error(`schema request timed out after ${timeout}ms`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function validateSchema(value: unknown): asserts value is ApiSchema {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("invalid API schema: expected an object");
  const schema = value as Record<string, unknown>;
  if (
    typeof schema.version !== "string" ||
    !/^Bot API \d+\.\d+$/.test(schema.version)
  )
    throw new Error(
      "invalid API schema: unsupported or missing Bot API version",
    );
  if (
    !schema.methods ||
    typeof schema.methods !== "object" ||
    Array.isArray(schema.methods)
  )
    throw new Error(
      "invalid API schema: methods catalog is missing or malformed",
    );
  const entries = Object.entries(schema.methods as Record<string, unknown>);
  if (!entries.length || entries.length > MAX_METHODS)
    throw new Error(
      `invalid API schema: method count must be 1..${MAX_METHODS}`,
    );
  for (const [key, raw] of entries) {
    if (!IDENTIFIER.test(key))
      throw new Error(`invalid API schema: malformed method ${key}`);
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw new Error(`invalid API schema: method ${key} is malformed`);
    const descriptor = raw as Record<string, unknown>;
    if (
      descriptor.name !== key ||
      (descriptor.fields !== null && !Array.isArray(descriptor.fields)) ||
      (Array.isArray(descriptor.fields) &&
        descriptor.fields.length > MAX_FIELDS_PER_METHOD) ||
      (descriptor.returns !== undefined &&
        (!Array.isArray(descriptor.returns) ||
          descriptor.returns.length > 64 ||
          descriptor.returns.some(
            (type) => typeof type !== "string" || !type || type.length > 256,
          )))
    )
      throw new Error(
        `invalid API schema: method ${key} has malformed name/fields`,
      );
    const fields = new Set<string>();
    for (const field of descriptor.fields ?? []) {
      if (!field || typeof field !== "object" || Array.isArray(field))
        throw new Error(
          `invalid API schema: method ${key} has malformed field`,
        );
      const f = field as Record<string, unknown>;
      if (
        typeof f.name !== "string" ||
        !IDENTIFIER.test(f.name) ||
        fields.has(f.name)
      )
        throw new Error(
          `invalid API schema: method ${key} has duplicate or malformed field`,
        );
      if (
        typeof f.required !== "boolean" ||
        !Array.isArray(f.types) ||
        f.types.length > 64 ||
        f.types.some((t) => typeof t !== "string" || !t || t.length > 256)
      )
        throw new Error(
          `invalid API schema: method ${key} field ${f.name} has malformed required/types metadata`,
        );
      fields.add(f.name);
    }
  }
  if (
    schema.types !== undefined &&
    (!schema.types ||
      typeof schema.types !== "object" ||
      Array.isArray(schema.types))
  )
    throw new Error("invalid API schema: types catalog is malformed");
  if (schema.types !== undefined) {
    const typeEntries = Object.entries(schema.types);
    if (typeEntries.length > MAX_TYPES)
      throw new Error(`invalid API schema: type count exceeds ${MAX_TYPES}`);
    for (const [key, raw] of typeEntries) {
      if (!IDENTIFIER.test(key))
        throw new Error(`invalid API schema: malformed type ${key}`);
      if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw new Error(`invalid API schema: type ${key} is malformed`);
      const descriptor = raw as Record<string, unknown>;
      if (
        descriptor.name !== key ||
        (descriptor.fields !== null && !Array.isArray(descriptor.fields)) ||
        (Array.isArray(descriptor.fields) &&
          descriptor.fields.length > MAX_FIELDS_PER_METHOD) ||
        (descriptor.subtypes !== undefined &&
          (!Array.isArray(descriptor.subtypes) ||
            descriptor.subtypes.length > MAX_TYPES ||
            descriptor.subtypes.some(
              (subtype) =>
                typeof subtype !== "string" || !IDENTIFIER.test(subtype),
            )))
      )
        throw new Error(
          `invalid API schema: type ${key} has malformed metadata`,
        );
      const fields = new Set<string>();
      for (const field of descriptor.fields ?? []) {
        if (!field || typeof field !== "object" || Array.isArray(field))
          throw new Error(
            `invalid API schema: type ${key} has malformed field`,
          );
        const f = field as Record<string, unknown>;
        if (
          typeof f.name !== "string" ||
          !IDENTIFIER.test(f.name) ||
          fields.has(f.name) ||
          typeof f.required !== "boolean" ||
          !Array.isArray(f.types) ||
          f.types.length > 64 ||
          f.types.some((t) => typeof t !== "string" || !t || t.length > 256)
        )
          throw new Error(
            `invalid API schema: type ${key} has malformed field metadata`,
          );
        fields.add(f.name);
      }
    }
  }
}

function schemaTypes(
  schema: ApiSchema,
): ReadonlyMap<string, ApiTypeDescriptor> {
  return new Map(
    Object.entries(schema.types ?? {}).map(([name, raw]) => {
      const descriptor = raw as {
        fields: Array<{
          name: string;
          required: boolean;
          types: string[];
        }> | null;
        subtypes?: string[];
      };
      return [
        name,
        {
          name,
          fields:
            descriptor.fields === null
              ? null
              : (descriptor.fields ?? []).map((field) => ({
                  name: field.name,
                  required: field.required,
                  types: [...field.types],
                })),
          subtypes: [...(descriptor.subtypes ?? [])],
        },
      ];
    }),
  );
}

export function schemaMethods(schema: ApiSchema): ApiMethod[] {
  validateSchema(schema);
  return Object.entries(schema.methods).map(([name, raw]) => {
    const descriptor = raw as {
      fields: Array<{
        name: string;
        required: boolean;
        types: string[];
      }> | null;
      returns?: string[];
    };
    return {
      name,
      parameters: (descriptor.fields ?? []).map((field) => ({
        name: field.name,
        required: field.required,
        types: [...field.types],
      })),
      ...(descriptor.returns === undefined
        ? {}
        : { returns: [...descriptor.returns] }),
    };
  });
}
export function indexMethods(schema: ApiSchema): Map<string, MethodDescriptor> {
  return new Map(
    schemaMethods(schema).map((method) => [
      method.name,
      {
        name: method.name,
        parameters: new Set(method.parameters.map((p) => p.name)),
        required: new Set(
          method.parameters.filter((p) => p.required).map((p) => p.name),
        ),
        types: new Map(method.parameters.map((p) => [p.name, p.types])),
      },
    ]),
  );
}
