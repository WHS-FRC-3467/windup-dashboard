/**
 * Turn a zod schema into the JSON Schema MCP clients read (tools/list inputSchema). Covers the
 * zod types tool inputs use; anything else becomes {} (accepts anything), and zod still checks it
 * when the tool runs. Reads zod 4's schema definitions (`_zod.def`); zod's own z.toJSONSchema is
 * not used because it words several things differently (safe-integer bounds, no
 * additionalProperties on input objects), and connector clients cache these schemas.
 */
import type { z } from "zod";

type Json = Record<string, unknown>;
type Schema = z.core.$ZodType;

export function toJsonSchema(schema: Schema): Json {
  const out = convert(schema);
  return out;
}

function withDescription(s: Schema, j: Json): Json {
  const d = (s as z.ZodType).description;
  return d && !j.description ? { ...j, description: d } : j;
}

/** The checks on a schema, as their definitions (`{ check: "min_length", minimum: 1 }`, ...). */
function checksOf(def: any): any[] {
  return (def.checks ?? []).map((c: any) => c._zod.def);
}

function convert(s: Schema): Json {
  const def: any = s._zod.def;
  switch (def.type) {
    case "object": {
      const shape = def.shape;
      const properties: Json = {};
      const required: string[] = [];
      for (const [k, v] of Object.entries<Schema>(shape)) {
        properties[k] = convert(v);
        if (!(v as z.ZodType).isOptional()) required.push(k);
      }
      const j: Json = { type: "object", properties, additionalProperties: false };
      if (required.length) j.required = required;
      return withDescription(s, j);
    }
    case "string": {
      const j: Json = { type: "string" };
      for (const c of [def, ...checksOf(def)]) {
        if (c.check === "min_length") j.minLength = c.minimum;
        else if (c.check === "max_length") j.maxLength = c.maximum;
        else if (c.check === "string_format" || c.format) {
          if (c.format === "regex") j.pattern = c.pattern.source;
          else if (c.format === "email") j.format = "email";
          else if (c.format === "url") j.format = "uri";
        }
      }
      return withDescription(s, j);
    }
    case "number": {
      const j: Json = { type: "number" };
      for (const c of [def, ...checksOf(def)]) {
        if (c.check === "number_format" || c.format) {
          if (c.format === "safeint" || c.format === "int32" || c.format === "uint32") j.type = "integer";
        } else if (c.check === "greater_than") j[c.inclusive ? "minimum" : "exclusiveMinimum"] = c.value;
        else if (c.check === "less_than") j[c.inclusive ? "maximum" : "exclusiveMaximum"] = c.value;
      }
      return withDescription(s, j);
    }
    case "boolean":
      return withDescription(s, { type: "boolean" });
    case "enum":
      return withDescription(s, { type: "string", enum: Object.values(def.entries) });
    case "literal":
      return withDescription(s, { const: def.values[0] });
    case "array": {
      const j: Json = { type: "array", items: convert(def.element) };
      for (const c of checksOf(def)) {
        if (c.check === "min_length") j.minItems = c.minimum;
        else if (c.check === "max_length") j.maxItems = c.maximum;
      }
      return withDescription(s, j);
    }
    case "optional":
      return withDescription(s, convert(def.innerType));
    case "default":
      return withDescription(s, { ...convert(def.innerType), default: def.defaultValue });
    case "nullable": {
      const inner = convert(def.innerType);
      const t = inner.type;
      return withDescription(s, typeof t === "string" ? { ...inner, type: [t, "null"] } : { anyOf: [inner, { type: "null" }] });
    }
    case "pipe":
      // .transform(): describe the input side, which is what the caller sends.
      return withDescription(s, convert(def.in));
    case "union":
      return withDescription(s, { anyOf: def.options.map((o: Schema) => convert(o)) });
    default:
      return withDescription(s, {});
  }
}
