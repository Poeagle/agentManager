import { readClaudeControls } from "./controls.js";
import { open } from "fs/promises";
import { constants } from "node:fs";
import { NATIVE_SESSION_ID_RE } from "../native-identifiers.js";
import { join } from "path";
import { resolveClaudeDir } from "./archive.js";
import type {
  AgentContext,
  AgentContextBreakdown,
} from "../types.js";

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_RECORDS = 200_000;
const MAX_RECORD_BYTES = 16 * 1024 * 1024;

const names: Record<string, string> = {
  system: "系统提示",
  injections: "上下文注入",
  tools: "工具 schemas",
  user: "用户消息",
  assistant: "助手回复（纯文本）",
  calls: "助手工具调用",
  results: "工具结果",
};

function tokens(text: string) {
  return text ? Math.max(1, Math.ceil(text.length / 3)) : 0;
}
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) => {
      if (!block || typeof block !== "object") return [];
      const value = block as Record<string, unknown>;
      if (value.type === "tool_result") return [contentText(value.content)];
      return typeof value.text === "string" ? [value.text] : [];
    })
    .join("\n");
}

export async function readClaudeContextBreakdown(
  context: AgentContext,
): Promise<AgentContextBreakdown> {
  if (!context.nativeId || !NATIVE_SESSION_ID_RE.test(context.nativeId) || !context.projectPath)
    throw Error("会话尚未绑定 Claude 原生记录");
  const directory = resolveClaudeDir(context.projectPath);
  if (!directory) throw Error("找不到 Claude 历史目录");
  const path = join(directory, `${context.nativeId}.jsonl`);
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  let partial = false;
  let text: string[];
  let read: number;
  try {
    const info = await file.stat();
    if (!info.isFile()) throw Error("Claude 原生记录暂不可用");
    const start = Math.max(0, info.size - MAX_BYTES);
    const bytes = Buffer.alloc(info.size - start);
    const {bytesRead} = await file.read(bytes, 0, bytes.length, start);
    partial = start > 0 || bytesRead < bytes.length;
    read = bytesRead;
    // Bound both bytes and physical lines from the end. An early cut can hide a
    // later compaction boundary and make obsolete messages look current.
    const tail = bytes.subarray(0, bytesRead);
    let end = tail.at(-1) === 10 ? tail.length - 1 : tail.length;
    let first = 0;
    for (let lines = 0; lines < MAX_RECORDS && end > 0; lines++) {
      const newline = tail.lastIndexOf(10, end - 1);
      first = newline + 1;
      end = newline;
    }
    if (first > 0) partial = true;
    else if (start > 0) {
      const newline = tail.indexOf(10);
      first = newline < 0 ? tail.length : newline + 1;
    }
    text = tail.toString("utf8", first).split("\n");
  } finally {
    await file.close();
  }
  const categories = new Map<
    string,
    {
      id: string;
      name: string;
      tokens: number;
      count: number;
      detail: Map<string, { name: string; tokens: number; count: number }>;
    }
  >();
  let records = 0;
  let observedAt: string | null = null;
  let model: string | null = null;
  let compactions = 0;
  const add = (id: string, value: string, detail?: string) => {
    if (!value) return;
    const count = tokens(value);
    const category = categories.get(id) ?? {
      id,
      name: names[id],
      tokens: 0,
      count: 0,
      detail: new Map(),
    };
    category.tokens += count;
    category.count++;
    if (detail) {
      const key = category.detail.size < 100 ? detail.slice(0, 120) : "其他工具";
      const entry = category.detail.get(key) ?? {
        name: key,
        tokens: 0,
        count: 0,
      };
      entry.tokens += count;
      entry.count++;
      category.detail.set(key, entry);
    }
    categories.set(id, category);
  };
  for (const line of text) {
    if (!line) continue;
    if (Buffer.byteLength(line) > MAX_RECORD_BYTES) {
      partial = true;
      continue;
    }
    let record: any;
    try {
      record = JSON.parse(line);
    } catch {
      partial = true;
      continue;
    }
    records++;
    if (typeof record.timestamp === "string") observedAt = record.timestamp;
    if (
      record.type === "system" &&
      record.subtype === "compact_boundary"
    ) {
      compactions++;
      categories.clear();
      partial = true;
      continue;
    }
    const message = record.message;
    if (!message) continue;
    if (
      record.type === "assistant" &&
      typeof message.model === "string" &&
      !message.model.startsWith("<")
    )
      model = message.model;
    if (record.type !== "user" && record.type !== "assistant") continue;
    const content = Array.isArray(message.content) ? message.content : [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "tool_use") {
        add(
          "calls",
          JSON.stringify({ name: block.name, input: block.input }),
          String(block.name || "工具"),
        );
      }
      if (block.type === "tool_result") {
        add("results", contentText(block.content));
      }
    }
    if (
      record.type === "user" &&
      !content.some((block: any) => block?.type === "tool_result")
    )
      add(
        "user",
        contentText(message.content),
        /^# AGENTS\.md instructions/.test(
          contentText(message.content),
        )
          ? "项目规则"
          : undefined,
      );
    else if (
      record.type === "assistant" &&
      Array.isArray(message.content)
    )
      add("assistant", contentText(message.content));
  }
  const controls = await readClaudeControls(context).catch(() => null);
  const result: AgentContextBreakdown = {
    source: "jsonl",
    exact: false,
    method: "characters_div_3",
    checked_at: new Date().toISOString(),
    observed_at: controls?.usage_observed_at ?? observedAt,
    model,
    usage: controls?.usage ?? null,
    partial,
    warnings: partial ? [compactions ? "仅统计最近压缩边界后的可见记录。" : "日志不完整，仅统计可解析的记录。"] : [],
    files_read: 1,
    records_read: records,
    bytes_read: read,
    compactions,
    categories: [...categories.values()].map((category) => ({
      id: category.id,
      name: category.name,
      tokens: category.tokens,
      count: category.count,
      detail: [...category.detail.values()].slice(0, 100),
    })),
  };
  return result;
}
