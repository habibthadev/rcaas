import { z } from 'zod';

/** The OpenAPI document is parsed at the boundary into a small model the reference page renders from. */

const ParamSchema = z.object({
  name: z.string(),
  in: z.string(),
  required: z.boolean().optional(),
  description: z.string().optional(),
  example: z.unknown().optional(),
  schema: z
    .looseObject({
      type: z.union([z.string(), z.array(z.string())]).optional(),
      enum: z.array(z.unknown()).optional(),
      default: z.unknown().optional(),
      minimum: z.number().optional(),
      maximum: z.number().optional(),
      anyOf: z.array(z.unknown()).optional(),
    })
    .optional(),
});

const OperationSchema = z.object({
  summary: z.string(),
  description: z.string().optional(),
  tags: z.array(z.string()).default([]),
  parameters: z.array(ParamSchema).default([]),
});

const DocSchema = z.object({
  paths: z.record(z.string(), z.object({ get: OperationSchema.optional() })),
});

export type ParamKind = 'enum' | 'number' | 'text';

export interface ParamModel {
  name: string;
  kind: ParamKind;
  typeLabel: string;
  required: boolean;
  description: string;
  options: string[];
  defaultValue: string | undefined;
  min: number | undefined;
  max: number | undefined;
  example: string | undefined;
  advanced: boolean;
}

export interface OperationModel {
  id: string;
  path: string;
  tag: string;
  summary: string;
  description: string;
  params: ParamModel[];
}

const primaryType = (t: string | string[] | undefined): string | undefined =>
  Array.isArray(t) ? t.find((x) => x !== 'null') : t;

const stringify = (v: unknown): string | undefined =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined;

export function readOperations(doc: unknown): OperationModel[] {
  const parsed = DocSchema.parse(doc);
  return Object.entries(parsed.paths).flatMap(([path, item]) => {
    const op = item.get;
    if (!op) return [];
    const params = op.parameters
      .filter((p) => p.in === 'query')
      .map((p): ParamModel => {
        const schema = p.schema ?? {};
        const options = (schema.enum ?? []).flatMap((o) => stringify(o) ?? []);
        const type = primaryType(schema.type);
        const isNumber = type === 'number' || type === 'integer';
        const kind: ParamKind = options.length > 0 ? 'enum' : isNumber ? 'number' : 'text';
        return {
          name: p.name,
          kind,
          typeLabel:
            kind === 'enum'
              ? 'enum'
              : isNumber
                ? type
                : schema.anyOf
                  ? 'number | random'
                  : 'string',
          required: p.required ?? false,
          description: p.description ?? '',
          options,
          defaultValue: stringify(schema.default),
          min: schema.minimum,
          max: schema.maximum,
          example: stringify(p.example ?? schema['example']),
          advanced: /^(hue|lightness|chroma)(Min|Max)$/.test(p.name),
        };
      });
    return [
      {
        id: `get${path.replaceAll('/', '-')}`,
        path,
        tag: op.tags[0] ?? 'Other',
        summary: op.summary,
        description: op.description ?? '',
        params,
      },
    ];
  });
}
