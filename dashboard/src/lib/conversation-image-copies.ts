type Preview = {priority: number; show: (visible: boolean) => void};
type Copies = {blob: Blob; previews: Preview[]};

// Only compare equally sized, already authorized previews. Read in chunks so
// matching two large files never requires two full buffers on the phone.
async function sameBytes(a: Blob, b: Blob, signal: AbortSignal) {
  const chunk = 128 * 1024;
  for (let start = 0; start < a.size; start += chunk) {
    if (signal.aborted) return false;
    const [left, right] = await Promise.all([a, b].map(async blob =>
      new Uint8Array(await blob.slice(start, start + chunk).arrayBuffer())));
    for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
  }
  return true;
}

/** Scoped to one transcript. Only mounted previews participate. */
export class ConversationImageCopies {
  private buckets = new Map<string, {groups: Copies[]; pending: Promise<void>; count: number}>();

  add(turn: string, blob: Blob, preview: Preview, signal: AbortSignal) {
    const key = JSON.stringify([turn, blob.size]);
    const bucket = this.buckets.get(key) ?? {groups: [], pending: Promise.resolve(), count: 0};
    this.buckets.set(key, bucket);
    bucket.count++;
    let group: Copies | undefined;
    signal.addEventListener('abort', () => {
      if (--bucket.count === 0) this.buckets.delete(key);
      if (!group) return;
      const {previews} = group;
      const index = previews.indexOf(preview);
      previews.splice(index, 1);
      if (!previews.length) bucket.groups.splice(bucket.groups.indexOf(group), 1);
      // Let the rest of this commit unmount before promoting a surviving copy.
      else if (index === 0) queueMicrotask(() => previews[0]?.show(true));
    }, {once: true});

    // Serialize only this size bucket so simultaneous responses cannot both
    // become the first preview. Prefer generated images, then explicit Markdown.
    bucket.pending = bucket.pending.then(async () => {
      if (signal.aborted) return;
      for (const candidate of [...bucket.groups]) {
        const equal = await sameBytes(candidate.blob, blob, signal).catch(() => false);
        if (signal.aborted) return;
        if (equal && candidate.previews.length) {
          group = candidate;
          break;
        }
      }
      if (!group) {
        group = {blob, previews: []};
        bucket.groups.push(group);
      }
      const previous = group.previews[0];
      group.previews.push(preview);
      group.previews.sort((a, b) => b.priority - a.priority);
      if (group.previews[0] === preview) previous?.show(false);
      preview.show(group.previews[0] === preview);
    });
  }
}
