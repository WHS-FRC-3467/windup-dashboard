/**
 * Turn a zod schema into the JSON Schema MCP clients read (tools/list inputSchema). Covers the
 * zod types tool inputs use; anything else becomes {} (accepts anything), and zod still checks it
 * when the tool runs.
 */
import type { ZodTypeAny } from "zod";

type Json = Record<string, unknown>;

export function toJsonSchema(schema: ZodTypeAny): Json {
  const out = convert(schema);
  return out;
}

function withDescription(s: ZodTypeAny, j: Json): Json {
  const d = s.description;
  return d && !j.description ? { ...j, description: d } : j;
}

function convert(s: ZodTypeAny): Json {
  const def: any = s._def;
  switch (def.typeName) {
    case "ZodObject": {
      const shape = def.shape();
      const properties: Json = {};
      const required: string[] = [];
      for (const [k, v] of Object.entries<ZodTypeAny>(shape)) {
        properties[k] = convert(v);
        if (!v.isOptional()) required.push(k);
      }
      const j: Json = { type: "object", properties, additionalProperties: false };
      if (required.length) j.required = required;
      return withDescription(s, j);
    }
    case "ZodString": {
      const j: Json = { type: "string" };
      for (const c of def.checks ?? []) {
        if (c.kind === "min") j.minLength = c.value;
        else if (c.kind === "max") j.maxLength = c.value;
        else if (c.kind === "regex") j.pattern = c.regex.source;
        else if (c.kind === "email") j.format = "email";
        else if (c.kind === "url") j.format = "uri";
      }
      return withDescription(s, j);
    }
    case "ZodNumber": {
      const j: Json = { type: "number" };
      for (const c of def.checks ?? []) {
        if (c.kind === "int") j.type = "integer";
        else if (c.kind === "min") j[c.inclusive ? "minimum" : "exclusiveMinimum"] = c.value;
        else if (c.kind === "max") j[c.inclusive ? "maximum" : "exclusiveMaximum"] = c.value;
      }
      return withDescription(s, j);
    }
    case "ZodBoolean":
      return withDescription(s, { type: "boolean" });
    case "ZodEnum":
      return withDescription(s, { type: "string", enum: [...def.values] });
    case "ZodLiteral":
      return withDescription(s, { const: def.value });
    case "ZodArray": {
      const j: Json = { type: "array", items: convert(def.type) };
      if (def.minLength) j.minItems = def.minLength.value;
      if (def.maxLength) j.maxItems = def.maxLength.value;
      return withDescription(s, j);
    }
    case "ZodOptional":
      return withDescription(s, convert(def.innerType));
    case "ZodDefault":
      return withDescription(s, { ...convert(def.innerType), default: def.defaultValue() });
    case "ZodNullable": {
      const inner = convert(def.innerType);
      const t = inner.type;
      return withDescription(s, typeof t === "string" ? { ...inner, type: [t, "null"] } : { anyOf: [inner, { type: "null" }] });
    }
    case "ZodEffects":
      return withDescription(s, convert(def.schema));
    case "ZodUnion":
      return withDescription(s, { anyOf: def.options.map((o: ZodTypeAny) => convert(o)) });
    default:
      return withDescription(s, {});
  }
}
