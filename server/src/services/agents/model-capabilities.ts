import type {StoredProvider} from './management-store.js';

export interface ModelCapabilities {
  context_window?: number;
  input_modalities?: string[];
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function parseModelCapabilities(value: unknown): ModelCapabilities {
  const row = object(value);
  const window = [row.context_window,row.context_length,object(row.top_provider).context_length].find(
    (size): size is number => typeof size === 'number' && Number.isSafeInteger(size) && size > 0 && size <= 10_000_000,
  );
  const inputs = row.input_modalities ?? object(row.architecture).input_modalities;
  const image = object(object(row.capabilities).image_input).supported;
  const modalities = Array.isArray(inputs) && inputs.length <= 12 && inputs.every(
    input => typeof input === 'string' && /^[a-z][a-z_]{0,29}$/.test(input),
  ) ? [...new Set<string>(inputs)] : typeof image === 'boolean' ? image ? ['text','image'] : ['text'] : undefined;
  return {...window ? {context_window:window} : {}, ...modalities ? {input_modalities:modalities} : {}};
}

export function storedModelCapabilities(value: unknown): Record<string, ModelCapabilities> {
  if (typeof value !== 'string' || value.length > 64_000) return {};
  try {
    return Object.fromEntries(Object.entries(object(JSON.parse(value))).slice(0,256).flatMap(([model, row]) => {
      const caps = parseModelCapabilities(row);
      return model.length <= 200 && Object.keys(caps).length ? [[model,caps]] : [];
    }));
  } catch { return {}; }
}

export function saveModelCapabilities(next:StoredProvider['fields'], previous?:StoredProvider['fields'], supplied?:unknown,
  models = Array.isArray(next.models) ? next.models : [], key: 'modelCapabilities' | 'modelContextOverrides' = 'modelCapabilities') {
  const prior = next.baseUrl === previous?.baseUrl ? storedModelCapabilities(previous?.[key]) : {};
  const observed = storedModelCapabilities(supplied);
  const entries = models.flatMap(model => {
    const caps = {...(Object.hasOwn(prior,model)?prior[model]:{}),...(Object.hasOwn(observed,model)?observed[model]:{})};
    return Object.keys(caps).length ? [[model,caps]] : [];
  });
  delete next[key];
  if (entries.length) next[key] = JSON.stringify(Object.fromEntries(entries));
}

export function storedModelImageOverrides(value: unknown): Record<string, boolean> {
  if (typeof value !== 'string' || value.length > 64_000) return {};
  try {
    return Object.fromEntries(Object.entries(object(JSON.parse(value))).slice(0, 256).filter(
      (entry): entry is [string, boolean] => entry[0].length <= 200 && typeof entry[1] === 'boolean',
    ));
  } catch { return {}; }
}

export function saveModelImageOverrides(next: StoredProvider['fields'], previous?: StoredProvider['fields'], supplied?: unknown,
  models = Array.isArray(next.models) ? next.models : []) {
  const prior = next.baseUrl === previous?.baseUrl ? storedModelImageOverrides(previous?.modelImageOverrides) : {};
  const combined = { ...prior, ...storedModelImageOverrides(supplied) };
  const entries = models.filter(model => Object.hasOwn(combined, model)).map(model => [model, combined[model]]);
  delete next.modelImageOverrides;
  if (entries.length) next.modelImageOverrides = JSON.stringify(Object.fromEntries(entries));
}

export function modelImageOverride(fields: StoredProvider['fields'] | undefined, model: string): boolean | undefined {
  const overrides = storedModelImageOverrides(fields?.modelImageOverrides);
  return Object.hasOwn(overrides, model) ? overrides[model] : undefined;
}

export function applyImageOverride(inputs: unknown, supportsImages: boolean): string[] {
  const modalities = Array.isArray(inputs)
    ? inputs.filter((value): value is string => typeof value === 'string' && value !== 'image')
    : ['text'];
  return supportsImages ? [...modalities, 'image'] : modalities;
}

// Key editors submit the complete override map. An omitted field preserves
// existing values across discovery, while an empty map resets to discovery.
export function saveApiWindows(fields: StoredProvider['fields'], previous: StoredProvider['fields'] | undefined,
  value: unknown, models: string[]) {
  if (value !== undefined) {
    const parsed = storedModelCapabilities(value);
    try {
      const input = JSON.parse(String(value));
      if (!input || typeof input !== 'object' || Array.isArray(input) ||
          Object.keys(input).some(id => !models.includes(id) || parsed[id]?.context_window === undefined)) throw Error();
    } catch {
      throw Object.assign(Error('模型上下文窗口无效'), {statusCode:400});
    }
  }
  saveModelCapabilities(fields, value === undefined ? previous : undefined, value, models, 'modelContextOverrides');
}
