/** The native receipt and the visible sample can have different coverage. */
export type ContextBreakdown<Usage> = {
  source: 'jsonl' | 'model_request' | 'journal';
  checked_at: string;
  observed_at: string | null;
  model: string | null;
  usage: Usage;
  partial: boolean;
  warnings: string[];
  files_read?: number;
  records_read: number;
  bytes_read?: number;
  compactions?: number;
  categories: Array<{
    id: string;
    name: string;
    tokens: number | null;
    count: number;
    detail: Array<{name: string; tokens: number; count: number}>;
  }>;
} & ({exact: false; method: 'characters_div_3' | 'approximate'} | {exact: true; method: 'tokenizer' | 'native'});
