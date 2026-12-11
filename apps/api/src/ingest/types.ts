export type Block = { kind: 'text' | 'table'; text: string; heading?: string };
export type ParsedPage = { page: number | null; blocks: Block[] };
export type ParsedDoc = { pages: ParsedPage[]; warnings: string[] };
export type Item = { str: string; x: number; y: number; w: number; h: number };
