import { z } from 'zod';

export const namespaceSchema = z.string().min(1).max(160)
  .regex(/^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/);
export const memoryType = z.enum(['preference', 'fact', 'decision', 'status']);
export const deviceTags = z.array(z.string().trim().min(1).max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).toLowerCase()).max(20);
export const scopeShape = {
  namespaces: z.array(namespaceSchema).min(1).max(20),
  include_descendants: z.boolean().default(false),
  tags: z.array(z.string().trim().min(1).max(64)).max(20).default([]),
  device_tags: deviceTags.default([]),
  type: memoryType.optional(),
};
export const scopeSchema = z.object(scopeShape).strict();
export type MemoryScope = z.output<typeof scopeSchema>;

export const scopeFilter = `(namespace=ANY($1::text[]) OR ($2::boolean AND EXISTS (
  SELECT 1 FROM unnest($1::text[]) AS scopes(parent)
  WHERE left(namespace,length(parent)+1)=parent||'/')))
  AND tags @> $3::text[] AND ($4::text IS NULL OR type=$4)
  AND device_tags @> $5::text[]`;

export function scopeValues(scope: MemoryScope) {
  return [scope.namespaces, scope.include_descendants, scope.tags, scope.type ?? null, scope.device_tags];
}
