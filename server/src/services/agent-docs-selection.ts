/** Project an already authorized JSON result, before the MCP/batch size limits.
 * Arrays retain order and row count. A field missing on one heterogeneous row
 * is omitted there; a path matching no rows is reported instead of guessing. */
type Branch = Map<string, Branch>;
const continuation = new Set(['complete','next_before','next_cursor','next_offset','has_more','hasMore','oldestSeq','truncated','running_count','unknown_count','checked_count','body_search_limited']);

export function selectResult(data: unknown, paths: string[]) {
  const tree: Branch = new Map();
  for (const path of paths) {
    let branch = tree;
    for (const key of path.split('.')) {
      if (!branch.has(key)) branch.set(key,new Map());
      branch = branch.get(key)!;
    }
  }
  const matched = new Set<Branch>();
  function visit(value: unknown, branch: Branch): unknown {
    if (!branch.size) {
      matched.add(branch);
      return value;
    }
    // A null intermediate or empty collection cannot disprove nested fields.
    if (value === null || (Array.isArray(value) && !value.length)) {
      matched.add(branch);
      return value;
    }
    if (Array.isArray(value)) return value.map(item => visit(item,branch));
    if (typeof value !== 'object') return null;
    const record = value as Record<string,unknown>;
    const result: Record<string,unknown> = Object.create(null);
    for (const [key,next] of branch) {
      if (Object.hasOwn(record,key)) result[key] = visit(record[key],next);
    }
    for (const key of continuation) {
      if (Object.hasOwn(record,key) && (record[key] === null || typeof record[key] !== 'object')) result[key] = record[key];
    }
    return result;
  }
  function complete(branch: Branch): boolean {
    if (matched.has(branch)) return true;
    if (!branch.size) return false;
    for (const next of branch.values()) if (!complete(next)) return false;
    return true;
  }
  const projected = visit(data,tree);
  return complete(tree) ? {data:projected} : null;
}
