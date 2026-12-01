/** Metadata consumed by the TypeScript HTTP server. */
export const catalog: ReadonlyArray<{
  id: string;
  title: string;
  description: string;
  group: string;
  sourceLimit: number;
  format: string;
  example: string;
  parameter?: { label: string; example: string };
}>;
