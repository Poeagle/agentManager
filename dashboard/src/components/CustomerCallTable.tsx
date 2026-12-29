import { useMemo, useState } from 'react';
import { useTableRows, filterKey, type TableColumn, type ColumnFilter } from './table/use-table-model';
import { formatDisplayTimestamp } from '../lib/display-clock';

export type Call = {
  id: number;
  started_at: number;
  ip: string;
  cache_session: string | null;
  model: string;
  protocol: string;
  stream: boolean;
  status: string;
  http_status: number | null;
  duration_ms: number | null;
  first_token_ms: number | null;
  tokens_per_second: number | null;
  input_tokens: number | null;
  cached_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  has_content: boolean;
};
export const labels: Record<string, string> = {
  success: '成功',
  failed: '失败',
  running: '进行中',
  interrupted: '已中断',
  incomplete: '未完成',
  unknown: '未知',
};

type Usage = Pick<Call, 'input_tokens' | 'cached_tokens'>;
function percentage({ input_tokens: input, cached_tokens: cached }: Usage) {
  return input != null && input > 0 && cached != null && cached >= 0 && cached <= input
    ? (100 * cached) / input
    : null;
}
export function cacheRate(row: Usage) {
  const rate = percentage(row);
  return rate == null ? '—' : rate.toFixed(2) + '%';
}

export const sessionSource = (r: Call) =>
  !r.cache_session ? '未记录' : r.cache_session.startsWith('S-') ? '客户端' : '前缀';
export const protocolLabel = (r: Call) => (r.protocol === 'responses' ? 'Responses' : 'Chat');
export const streamLabel = (r: Call) =>
  r.stream ? '流式' : r.status === 'failed' && r.input_tokens == null ? '未知' : '非流式';
export const actionLabel = (r: Call, canView: boolean) =>
  !r.has_content ? '—' : canView ? '详情' : '仅签发人';
const seconds = (ms: number | null) => (ms == null ? null : ms / 1000);

type Column = {
  name: string;
  kind: 'text' | 'choice' | 'range';
  value: (r: Call, canView: boolean) => number | string | null;
  unit?: string;
};
const columns = {
  time: { name: '请求时间', kind: 'text', value: (r) => formatDisplayTimestamp(r.started_at) },
  ip: { name: '来源 IP', kind: 'text', value: (r) => (r.ip === 'unknown' ? '未知' : r.ip) },
  session: { name: '缓存会话', kind: 'text', value: (r) => r.cache_session ?? null },
  source: { name: '会话来源', kind: 'choice', value: sessionSource },
  model: { name: '模型', kind: 'choice', value: (r) => r.model },
  protocol: { name: '协议', kind: 'choice', value: protocolLabel },
  stream: { name: '传输方式', kind: 'choice', value: streamLabel },
  status: { name: '状态', kind: 'choice', value: (r) => labels[r.status] ?? '未知' },
  http: {
    name: '上游 HTTP',
    kind: 'choice',
    value: (r) => (r.http_status == null ? null : String(r.http_status)),
  },
  input: { name: '输入', kind: 'range', value: (r) => r.input_tokens },
  cached: { name: '缓存', kind: 'range', value: (r) => r.cached_tokens },
  rate: { name: '缓存率', kind: 'range', unit: '%', value: percentage },
  output: { name: '输出', kind: 'range', value: (r) => r.output_tokens },
  first: { name: '首字', kind: 'range', unit: '秒', value: (r) => seconds(r.first_token_ms) },
  duration: { name: '耗时', kind: 'range', unit: '秒', value: (r) => seconds(r.duration_ms) },
  speed: { name: '生成速度', kind: 'range', unit: 'Token/s', value: (r) => r.tokens_per_second },
  action: { name: '操作', kind: 'choice', value: actionLabel },
} satisfies Record<string, Column>;
type Field = keyof typeof columns;
const fields = Object.keys(columns) as Field[];
const collator = new Intl.Collator('zh-CN', { numeric: true });
const pageSize = 15;
type Filter = { text?: string; min?: string; max?: string };
type Filters = Partial<Record<Field, Filter>>;
const empty: Call[] = [];

function tableColumns(canView: boolean): TableColumn<Call>[] {
  return fields.map((key) => {
    const col: Column = columns[key];
    return {
      key,
      title: col.name,
      value: (r) => {
        const v = col.value(r, canView);
        // A range uses displayed precision. Order close measurements by the original value.
        if (typeof v === 'number' && (key === 'rate' || ((key === 'first' || key === 'duration') && v >= 1)))
          return Number(v.toFixed(2));
        return v;
      },
      compare:
        key === 'time'
          ? (a, b) => a.started_at - b.started_at
          : col.kind === 'range'
            ? (a, b) => Number(col.value(a, canView)) - Number(col.value(b, canView))
            : undefined,
      format: key === 'session' ? (v) => String(v ?? '未记录') : undefined,
    };
  });
}

export function useCallTable(calls: Call[] = empty, canView = false) {
  const [field, setField] = useState<Field>('session');
  const [filters, setFilters] = useState<Filters>({});
  const [sort, setSort] = useState<Field>('time');
  const [desc, setDesc] = useState(true);
  const [index, setIndex] = useState(0);
  const current: Column = columns[field];
  const filter = filters[field] ?? {};
  const active = fields.filter((f) => filters[f]);
  const options = useMemo(
    () =>
      current.kind === 'choice'
        ? [...new Set(calls.map((r) => String(current.value(r, canView) ?? '—')))].sort(collator.compare)
        : [],
    [calls, canView, current],
  );
  const descriptors = useMemo(() => tableColumns(canView), [canView]);
  const ordering = useMemo(
    () => ({ key: sort, direction: desc ? ('desc' as const) : ('asc' as const) }),
    [sort, desc],
  );
  const constraints = useMemo(() => {
    const result: Record<string, ColumnFilter> = {};
    for (const key of fields) {
      const f = filters[key];
      if (!f) continue;
      result[key] =
        columns[key].kind === 'choice'
          ? { values: [filterKey(f.text === '—' && key === 'http' ? null : f.text)] }
          : { ...f, text: f.text?.trim() };
    }
    return result;
  }, [filters]);
  const results = useTableRows(calls, descriptors, ordering, constraints);
  const page = Math.min(index, Math.max(0, Math.ceil(results.length / pageSize) - 1));
  const rows = results.slice(page * pageSize, (page + 1) * pageSize);

  function update(key: Field, next: Filter) {
    const copy = { ...filters };
    if (next.text || next.min || next.max) copy[key] = next;
    else delete copy[key];
    setFilters(copy);
    setIndex(0);
  }
  function order(f: Field) {
    setDesc(f === sort ? !desc : f === 'time' || columns[f].kind === 'range');
    setSort(f);
    setIndex(0);
  }
  function heading(f: Field) {
    return (
      <button
        type="button"
        aria-label={'按' + columns[f].name + '排序'}
        title={'按' + columns[f].name + '排序并切换筛选列'}
        aria-pressed={sort === f}
        onClick={() => {
          order(f);
          setField(f);
        }}
      >
        {columns[f].name}
        {sort === f ? (desc ? ' ↓' : ' ↑') : ''}
      </button>
    );
  }
  function header(first: Field, second?: Field, hint?: string) {
    const selected = sort === first || sort === second;
    return (
      <th scope="col" title={hint} aria-sort={selected ? (desc ? 'descending' : 'ascending') : undefined}>
        {heading(first)}
        {second && <small>{heading(second)}</small>}
        {first === 'speed' && <small>Token/s</small>}
      </th>
    );
  }
  const choices = fields.map((f) => (
    <option key={f} value={f}>
      {columns[f].name}
    </option>
  ));
  const controls = (
    <div className="ck-call-controls" role="group" aria-label="调用记录筛选与排序">
      <label>
        筛选
        <select aria-label="筛选列" value={field} onChange={(e) => setField(e.target.value as Field)}>
          {choices}
        </select>
      </label>
      {current.kind === 'choice' ? (
        <select
          aria-label={'筛选' + current.name}
          value={filter.text ?? ''}
          onChange={(e) => update(field, { text: e.target.value })}
        >
          <option value="">全部</option>
          {filter.text && !options.includes(filter.text) && <option>{filter.text}</option>}
          {options.map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      ) : current.kind === 'text' ? (
        <input
          type="search"
          aria-label={'搜索' + current.name}
          placeholder={field === 'time' ? '日期或时间' : '搜索' + current.name}
          value={filter.text ?? ''}
          onChange={(e) => update(field, { text: e.target.value })}
        />
      ) : (
        <div className="ck-call-range">
          <input
            type="number"
            min="0"
            step="any"
            aria-label={current.name + '最小值'}
            placeholder="最小值"
            value={filter.min ?? ''}
            onChange={(e) => update(field, { ...filter, min: e.target.value })}
          />
          至
          <input
            type="number"
            min="0"
            step="any"
            aria-label={current.name + '最大值'}
            placeholder="最大值"
            value={filter.max ?? ''}
            onChange={(e) => update(field, { ...filter, max: e.target.value })}
          />
          {current.unit}
        </div>
      )}
      <label>
        排序
        <select aria-label="排序列" value={sort} onChange={(e) => order(e.target.value as Field)}>
          {choices}
        </select>
        <button type="button" className="ck-link" aria-label="切换排序方向" onClick={() => order(sort)}>
          {desc ? '降序 ↓' : '升序 ↑'}
        </button>
      </label>
      {active.length > 0 && (
        <div className="ck-call-tags">
          {active.map((f) => {
            const { text, min, max } = filters[f]!;
            const col: Column = columns[f];
            return (
              <button key={f} title={'移除' + col.name + '筛选'} onClick={() => update(f, {})}>
                {col.name} {text ?? (min || '不限') + ' – ' + (max || '不限') + (col.unit ?? '')} ×
              </button>
            );
          })}
          <button
            className="ck-link"
            onClick={() => {
              setFilters({});
              setIndex(0);
            }}
          >
            清空筛选
          </button>
        </div>
      )}
    </div>
  );
  function focusSession(session: string) {
    setField('session');
    update('session', { text: session });
  }
  return {
    controls,
    header,
    rows,
    focusSession,
    page,
    setIndex,
    total: results.length,
    hasNext: (page + 1) * pageSize < results.length,
    filtered: active.length > 0,
  };
}
