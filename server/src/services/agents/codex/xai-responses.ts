type JsonObject = Record<string, any>;

const allowedToolTypes = new Set([
  'function', 'web_search', 'x_search', 'image_generation', 'collections_search',
  'file_search', 'code_execution', 'code_interpreter', 'mcp', 'shell', 'tool_search',
]);

const toolAliases: Record<string, string> = {
  web_search_preview: 'web_search',
  local_shell: 'shell',
};

const unsupportedToolFields = ['external_web_access', 'search_context_size'];

const inputSchema = {
  type: 'object',
  properties: {
    input: { type: 'string', description: 'Complete tool input, exactly as the tool expects it.' },
  },
  required: ['input'],
  additionalProperties: false,
};

export type XaiRewriteState = {
  custom: Set<string>;
  namespaces: Map<string, { namespace: string; name: string }>;
  clientSearch?: string;
  convertedItems: Set<string>;
  arguments: Map<string, string>;
};

import {isXaiResponsesHost,responsesBridgeUrl} from '../responses-endpoint.js';
import { directEndpoint, openAiBaseUrl, protocolSelector } from '../model-routing.js';
import type { StoredProvider } from '../management-store.js';

// This Responses route rejects image-only tool results even though it accepts
// the identical images alongside text. Match only the verified API roots.
export function requiresToolImageText(base: string, model: unknown): boolean {
  return model === 'gpt-6.3-astra' && openAiBaseUrl(base.replace(/\/+$/, '').replace(/\/responses$/, '')) === 'https://xindu.xyz/v1';
}

// A shared app-server has one URL for its entire model catalog. Mixed catalogs
// need the per-model router, even when the current default accepts Responses.
export function codexEngineUsesLocalBridge(fields: StoredProvider['fields']): boolean {
  const base = typeof fields.baseUrl === 'string' ? fields.baseUrl : '';
  if (isXaiResponsesHost(base)) return true;
  const shared = fields.upstreamId || fields.sourceBinding;
  if (shared && (!URL.canParse(base) || !directEndpoint(new URL(base)) ||
      !Array.isArray(fields.models) || !fields.models.length || fields.command || (Array.isArray(fields.launchArgs) && fields.launchArgs.length))) return true;
  const select = protocolSelector(fields, 'responses');
  return Array.isArray(fields.models) && fields.models.length
    ? fields.models.some(model => select(model, fields.protocol ?? 'responses') !== 'responses' ||
      (!!shared && requiresToolImageText(base, model)))
    : !!fields.protocol && fields.protocol !== 'responses';
}

export function codexEngineBaseUrl(providerId: string, fields: StoredProvider['fields'], port: number): string {
  const baseUrl = typeof fields.baseUrl === 'string' ? fields.baseUrl : '';
  if (!codexEngineUsesLocalBridge(fields)) return fields.upstreamId || fields.sourceBinding
    ? openAiBaseUrl(baseUrl.replace(/\/(responses|messages|chat\/completions|models)\/?$/, '')) : baseUrl;
  return responsesBridgeUrl(providerId,port);
}

/** CLI overrides that send one Codex provider through the local xAI bridge.
 * configProviderId is the TOML provider. routeProviderId is the proxy path, which
 * stays "native" for the shared Codex home even when the TOML id differs. */
export function codexXaiBridgeLaunchArgs(configProviderId: string, routeProviderId: string, port: number): string[] {
  const baseUrl = responsesBridgeUrl(routeProviderId,port);
  const key = (field: string, value: string) => `model_providers.${configProviderId}.${field}=${value}`;
  return [
    '-c', key('base_url', JSON.stringify(baseUrl)),
    '-c', key('env_key', JSON.stringify('AGENTMANAGER_PROVIDER_API_KEY')),
    '-c', key('wire_api', '"responses"'),
    '-c', key('requires_openai_auth', 'false'),
    '-c', key('supports_websockets', 'false'),
  ];
}

export function createXaiRewriteState(): XaiRewriteState {
  return { custom: new Set(), namespaces: new Map(), convertedItems: new Set(), arguments: new Map() };
}

function flatName(namespace: string, name: string): string {
  return `${namespace}__${name}`;
}

function customFunction(tool: JsonObject, name: string): JsonObject {
  const description = [tool.description, 'Pass the entire tool payload as the input string.']
    .filter(part => typeof part === 'string' && part.trim())
    .join('\n');
  return {
    type: 'function',
    name,
    ...(description ? { description } : {}),
    parameters: inputSchema,
  };
}

function cleanTool(tool: JsonObject): JsonObject {
  const next = { ...tool };
  for (const field of unsupportedToolFields) delete next[field];
  const alias = toolAliases[String(next.type)];
  if (alias) next.type = alias;
  return next;
}

function lowerTools(tools: unknown, state: XaiRewriteState): JsonObject[] {
  if (!Array.isArray(tools)) return [];
  const lowered: JsonObject[] = [];
  for (const entry of tools) {
    if (!entry || typeof entry !== 'object') continue;
    const tool = entry as JsonObject;
    if (tool.type === 'namespace' && typeof tool.name === 'string' && Array.isArray(tool.tools)) {
      for (const child of tool.tools) {
        if (!child || typeof child !== 'object' || typeof child.name !== 'string') continue;
        const name = flatName(tool.name, child.name);
        state.namespaces.set(name, { namespace: tool.name, name: child.name });
        if (child.type === 'custom') {
          state.custom.add(name);
          lowered.push(customFunction(child, name));
        } else if (child.type === 'function' || allowedToolTypes.has(child.type)) {
          lowered.push(cleanTool({ ...child, name }));
        }
      }
      continue;
    }
    if (tool.type === 'custom' && typeof tool.name === 'string') {
      state.custom.add(tool.name);
      lowered.push(customFunction(tool, tool.name));
      continue;
    }
    const cleaned = cleanTool(tool);
    if (allowedToolTypes.has(cleaned.type)) lowered.push(cleaned);
  }
  return lowered;
}

function toolInput(item: JsonObject): string {
  if (typeof item.input === 'string') return item.input;
  if (item.input == null) return '';
  return JSON.stringify(item.input);
}

function unwrapInput(value: unknown): string {
  if (value == null || value === '') return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.input === 'string') return parsed.input;
  } catch { /* The model returned the payload itself. */ }
  return text;
}

function rewriteInputItem(item: JsonObject, state: XaiRewriteState): JsonObject | null {
  // Codex replays absent reasoning content as null. xAI accepts omission or an array.
  if (item.type === 'reasoning' && item.content === null) delete item.content;
  if (item.type === 'additional_tools') return null;
  if (item.type === 'tool_search_call' && item.execution === 'client') {
    const { execution: _execution, arguments: args, ...rest } = item;
    return { ...rest, type: 'function_call', name: state.clientSearch ?? 'tool_search', arguments: JSON.stringify(args ?? {}) };
  }
  if (item.type === 'custom_tool_call' && typeof item.name === 'string') {
    const name = typeof item.namespace === 'string' && item.namespace
      ? flatName(item.namespace, item.name)
      : item.name;
    if (typeof item.namespace === 'string' && item.namespace) state.namespaces.set(name, { namespace: item.namespace, name: item.name });
    state.custom.add(name);
    return {
      ...item,
      type: 'function_call',
      name,
      arguments: JSON.stringify({ input: toolInput(item) }),
      namespace: undefined,
      input: undefined,
    };
  }
  if (item.type === 'custom_tool_call_output') return { ...item, type: 'function_call_output' };
  if (item.type === 'function_call' && typeof item.namespace === 'string' && item.namespace && typeof item.name === 'string') {
    const name = flatName(item.namespace, item.name);
    state.namespaces.set(name, { namespace: item.namespace, name: item.name });
    return { ...item, name, namespace: undefined };
  }
  return item;
}

/** Rewrite a Codex Responses request into the tool dialect xAI accepts. */
export function adaptXaiResponsesBody(body: JsonObject, state = createXaiRewriteState()): JsonObject {
  const next: JsonObject = structuredClone(body);
  const tools = lowerTools(next.tools, state);
  const names = new Set(tools.map(tool => tool.name));
  // Codex may repeat the same discovery results in additional_tools and in history.
  for (const [index, item] of (Array.isArray(next.input) ? next.input : []).entries()) {
    if (item?.type !== 'additional_tools' && !(item?.type === 'tool_search_output' && item.execution === 'client')) continue;
    const discovered = lowerTools(item.tools, state);
    if (item.type === 'tool_search_output') {
      const output = JSON.stringify(discovered.map(tool => tool.name).filter(Boolean));
      next.input[index] = { type: 'function_call_output', call_id: item.call_id, output };
    }
    for (const tool of discovered) {
      if (tool.name && names.has(tool.name)) continue;
      if (tool.name) names.add(tool.name);
      tools.push(tool);
    }
  }
  // xAI only executes native search server-side. Keep discovery in Codex via a function call.
  const search = tools.find(tool => tool.type === 'tool_search' && tool.execution === 'client');
  if (search) {
    let name = 'tool_search';
    while (names.has(name)) name = `_${name}`;
    state.clientSearch = name;
    delete search.execution;
    Object.assign(search, { type: 'function', name });
    if (next.tool_choice?.type === 'tool_search') next.tool_choice = { type: 'function', name };
    for (const tool of tools) delete tool.defer_loading;
  }
  if (tools.length) next.tools = tools;
  else delete next.tools;
  if (Array.isArray(next.input)) next.input = next.input.flatMap((item: JsonObject) => {
    if (!item || typeof item !== 'object') return [];
    const rewritten = rewriteInputItem(item, state);
    return rewritten ? [rewritten] : [];
  });
  if (next.tool_choice && typeof next.tool_choice === 'object') {
    if (next.tool_choice.type === 'custom') next.tool_choice = { ...next.tool_choice, type: 'function' };
    if (typeof next.tool_choice.namespace === 'string' && typeof next.tool_choice.name === 'string') {
      const name = flatName(next.tool_choice.namespace, next.tool_choice.name);
      state.namespaces.set(name, { namespace: next.tool_choice.namespace, name: next.tool_choice.name });
      next.tool_choice = { ...next.tool_choice, type: next.tool_choice.type === 'custom' ? 'function' : next.tool_choice.type, name, namespace: undefined };
    }
  }
  return next;
}

function callArguments(item: JsonObject, state: XaiRewriteState): unknown {
  if (item.arguments) return item.arguments;
  return typeof item.id === 'string' ? state.arguments.get(item.id) : undefined;
}

function restoreCall(item: JsonObject, state: XaiRewriteState): JsonObject {
  if (item.type !== 'function_call' || typeof item.name !== 'string') return item;
  if (item.name === state.clientSearch) {
    const { name: _name, arguments: _args, ...rest } = item;
    const args = callArguments(item, state);
    let parsed = {};
    if (args) {
      try { parsed = JSON.parse(String(args)); } catch { /* Incomplete streamed arguments. */ }
    }
    return { ...rest, type: 'tool_search_call', execution: 'client', arguments: parsed };
  }
  const mapped = state.namespaces.get(item.name);
  const name = mapped?.name ?? item.name;
  if (!state.custom.has(item.name)) {
    return mapped ? { ...item, name, namespace: mapped.namespace } : item;
  }
  const { arguments: _args, ...rest } = item;
  return {
    ...rest,
    type: 'custom_tool_call',
    name,
    ...(mapped ? { namespace: mapped.namespace } : {}),
    input: unwrapInput(callArguments(item, state)),
  };
}

function rememberConvertedItem(item: JsonObject | undefined, state: XaiRewriteState): void {
  if ((item?.type === 'custom_tool_call' || item?.type === 'tool_search_call') && typeof item.id === 'string') state.convertedItems.add(item.id);
}

/** Restore one streamed or completed Responses payload for Codex. */
export function restoreXaiResponsesPayload(payload: JsonObject, state: XaiRewriteState): JsonObject {
  const next = { ...payload };
  if (next.item && typeof next.item === 'object') {
    next.item = restoreCall(next.item, state);
    rememberConvertedItem(next.item, state);
  }
  if (Array.isArray(next.output)) next.output = next.output.map((item: JsonObject) => restoreCall(item, state));
  if (next.response && typeof next.response === 'object') next.response = restoreXaiResponsesPayload(next.response, state);
  return next;
}

export function rewriteXaiEvent(payload: JsonObject, state: XaiRewriteState): JsonObject[] {
  const type = payload.type;
  const itemId = typeof payload.item_id === 'string' ? payload.item_id : '';
  if ((type === 'response.function_call_arguments.delta' || type === 'response.function_call_arguments.done') && state.convertedItems.has(itemId)) {
    const accumulated = `${state.arguments.get(itemId) ?? ''}${payload.delta ?? ''}`;
    state.arguments.set(itemId, type.endsWith('.done') ? String(payload.arguments ?? accumulated) : accumulated);
    return [];
  }
  return [restoreXaiResponsesPayload(payload, state)];
}
