import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Sparkles, SquareTerminal } from 'lucide-react';
import { stageDependencies } from '../../../server/src/shared/schedule';
import type { WorkflowStage, StageReceipt } from '../lib/api';
import { programLabels } from '../lib/scheduled-tasks';

export function WorkflowGraph({
  steps,
  selected,
  select,
  label,
}: {
  steps: (WorkflowStage | StageReceipt)[];
  selected: number;
  select: (i: number) => void;
  label: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, resize] = useState(640);
  const arrow = useId().replace(/:/g, '');
  useLayoutEffect(() => {
    const el = ref.current!;
    const measure = () => resize(el.clientWidth || 640);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const deps = steps.map(stageDependencies);
  const levels: number[] = [],
    groups: number[][] = [];
  deps.forEach((parents, i) => {
    const depth = parents.reduce((d, n) => Math.max(d, levels[n - 1] + 1), 0);
    levels.push(depth);
    (groups[depth] ??= []).push(i);
  });
  const lanes = Math.max(...groups.map((g) => g.length));
  const horizontal =
    width >= groups.length * 158 + (groups.length - 1) * 36 + 20 || lanes > Math.max(1, Math.floor(width / 145));
  // Use one column per dependency depth; narrow linear sequences flow downwards.
  const vertical = !horizontal;
  const cardH = 58;
  const cols = vertical ? lanes : groups.length;
  const gap = vertical ? 10 : 36;
  const cardW = Math.min(280, Math.floor((width - 20 - (cols - 1) * gap) / cols));
  const tight = cardW < 116;
  const height = tight ? steps.length * 68 + 10 : (vertical ? groups.length * 86 - 28 : lanes * 68 - 10) + 24;
  const boxes = steps.map((_, i) => {
    if (tight) return { x: 40, y: i * 68 + 10, w: width - 50 };
    const lane = groups[levels[i]];
    const slot = lane.indexOf(i);
    const col = vertical ? slot : levels[i];
    const count = vertical ? lane.length : groups.length;
    const x = (width - count * cardW - (count - 1) * gap) / 2 + col * (cardW + gap);
    const y = 12 + (vertical ? levels[i] * 86 : (lanes - lane.length) * 34 + slot * 68);
    return { x, y, w: cardW };
  });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const node = el.querySelector<HTMLElement>('button[aria-pressed=true]');
    if (node && (node.offsetTop < el.scrollTop || node.offsetTop + cardH > el.scrollTop + el.clientHeight))
      el.scrollTop = Math.max(0, node.offsetTop - el.clientHeight / 2 + cardH / 2);
  }, [selected, height]);
  function edge(from: number, to: number) {
    const a = boxes[from],
      b = boxes[to];
    if (tight) {
      const lane = 8 + (from % 4) * 5;
      return `M${a.x} ${a.y + 38} H${lane} V${b.y + 19} H${b.x - 2}`;
    }
    const jump = levels[to] - levels[from] > 1;
    if (vertical) {
      const x = a.x + a.w / 2,
        y = a.y + cardH,
        end = b.x + b.w / 2;
      if (jump) return `M${x} ${y} v10 H5 V${b.y - 12} H${end} V${b.y - 2}`;
      return `M${x} ${y} C${x} ${y + 16} ${end} ${b.y - 16} ${end} ${b.y - 2}`;
    }
    const x = a.x + a.w,
      y = a.y + cardH / 2,
      end = b.y + cardH / 2;
    if (jump) return `M${x} ${y} h12 V5 H${b.x - 14} V${end} H${b.x - 2}`;
    return `M${x} ${y} C${x + 20} ${y} ${b.x - 20} ${end} ${b.x - 2} ${end}`;
  }
  return (
    <section className="workflow-graph" role="group" aria-label={label} ref={ref}>
      <div style={{ height, position: 'relative' }}>
        <svg aria-hidden="true" width="100%" height={height}>
          <defs>
            <marker id={arrow} markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
              <path fill="context-stroke" d="M0 0L6 3L0 6Z" />
            </marker>
          </defs>
          {deps.flatMap((parents, i) =>
            parents.map((n) => (
              <path
                key={n + '-' + i}
                d={edge(n - 1, i)}
                stroke={selected === i || selected === n - 1 ? 'var(--accent)' : 'var(--text-secondary)'}
                strokeWidth="1.5"
                markerEnd={`url(#${arrow})`}
                fill="none"
              />
            )),
          )}
        </svg>
        {steps.map((step, i) => {
          const { x, y, w } = boxes[i];
          const Icon = step.runtime === 'ai' ? Sparkles : SquareTerminal;
          const state = 'status' in step ? step.status : undefined;
          return (
            <button
              key={i}
              type="button"
              title={step.name}
              style={{ top: y, left: x, width: w, height: cardH }}
              aria-pressed={i === selected}
              onClick={() => select(i)}
            >
              <strong>
                <Icon size={14} />
                <span>
                  {i + 1} · {step.name || '未命名'}
                </span>
              </strong>
              <span data-state={state}>
                {step.runtime === 'ai'
                  ? 'AI'
                  : step.runtime === 'python'
                    ? 'Python'
                    : step.runtime === 'node'
                      ? 'Node.js'
                      : 'Bash'}{' '}
                ·{' '}
                {state
                  ? state === 'pending'
                    ? '等待中'
                    : programLabels[state]
                  : !deps[i].length
                    ? '独立启动'
                    : 'when' in step && step.when === 'always'
                      ? '完成后执行'
                      : '成功后执行'}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
