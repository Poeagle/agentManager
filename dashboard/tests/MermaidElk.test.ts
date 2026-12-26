import { describe, expect, it } from 'vitest';
import ELK, { type ElkNode } from 'elkjs/lib/elk.bundled';
import MermaidElk from '../src/lib/mermaid-elk';

function graph(direction: string, pairs: string[]): ElkNode {
  return {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered', 'elk.direction': direction,
      'elk.layered.cycleBreaking.strategy': 'DEPTH_FIRST',
    },
    children: [...'ABCDE'].map(id => ({ id, width: 120, height: 40 })),
    edges: pairs.map(([a,b], i) => ({
      id: 'L_' + a + '_' + b + '_' + i, sources: [a], targets: [b],
      labels: a === 'D' && b === 'B' ? [{text:'退回', width:32, height:16}] : [],
    })),
  };
}

describe('Mermaid with ELK Layered', () => {
  it.each(['DOWN','UP','RIGHT','LEFT'])('keeps separate return ports and straight forward edges in %s', async direction => {
    const pairs = ['AB','BC','CD','DE','DB'];
    const layout = await new MermaidElk().layout(graph(direction, pairs));
    const edges = layout.edges!;
    expect(edges.map(edge => edge.sources[0] + edge.targets[0])).toEqual(pairs);
    const back = edges.at(-1)!;
    expect(back.labels![0].text).toBe('退回');
    const vertical = direction === 'DOWN' || direction === 'UP';
    for (const [id, point] of [['D',back.sections![0].startPoint], ['B',back.sections![0].endPoint]] as const) {
      const card = layout.children!.find(node => node.id === id)!;
      if (vertical) expect(point.x).toBeCloseTo(card.x!);
      else expect(point.y).toBeCloseTo(card.y! + card.height!);
    }
    for (const edge of edges.slice(0, -1)) {
      const section = edge.sections![0];
      expect(section.bendPoints ?? []).toEqual([]);
    }
  });

  it('preserves parallel edges and self-loops without creating a return', async () => {
    const layout = await new MermaidElk().layout(graph('DOWN', ['AB','AB','BB','BC']));
    expect(layout.edges!.map(e => e.sources[0]+e.targets[0])).toEqual(['AB','AB','BB','BC']);
    expect(layout.edges!.every(e => e.sections?.length)).toBe(true);
    expect(layout.children!.some(n => n.ports?.length)).toBe(false);
  });

  it('leaves grouped layouts to the upstream engine', async () => {
    const data = graph('DOWN', ['AB','BC','CA']);
    data.children!.push({id:'group',children:[{id:'child',width:120,height:40}]});
    const expected = await new ELK().layout(structuredClone(data));
    const actual = await new MermaidElk().layout(data);
    expect(actual.edges?.map(e => e.sections)).toEqual(expected.edges?.map(e => e.sections));
  });
});

// Every subset of two or more continuing branches for forks with 2–8 arms.
// Vary the length of each arm, card size, reading axis and return target.
// Keep all 466 layouts in their original directions with separate per-axis time budgets.
const directions = ['DOWN','RIGHT','UP','LEFT'];
it.each(directions)('keeps terminal branches independent and feedback on the requested side for %s forks', async direction => {
  const engine = new MermaidElk();
  let index = 0, tested = 0;
  for (let count = 2; count <= 8; count++) {
    for (let mask = 1; mask < 1 << count; mask++) {
      if (!(mask & (mask - 1))) continue;
      if (directions[index++ % directions.length] !== direction) continue;
      const target = mask % 2 ? 'A' : 'B';
      const pairs = ['AB','YZ','Z' + target];
      const nodes = [...'ABYZ'];
      for (let i = 0; i < count; i++) {
        let last = 'B';
        for (let step = 0; step <= i % 3; step++) {
          const next = 'CDEFGHIJKLMNOPQRSTUVWX'[nodes.length - 4];
          pairs.push(last + next);
          nodes.push(next);
          last = next;
        }
        if (mask & (1 << i)) pairs.push(last + 'Y');
      }
      const input = graph(direction, pairs);
      input.children = nodes.map((id,i) => ({id, width:100 + 9*(i%5), height:40 + 3*(i%4)}));
      for (const edge of input.edges!) {
        if (edge.targets[0] === 'Y') edge.labels = [{text:'完成', width:80, height:16}];
      }
      const result = await engine.layout(input);
      const key = count + '/' + mask + ' ' + direction;
      expect(result.edges!.map(e => e.sources[0] + e.targets[0]), key).toEqual(pairs);
      expect(result.edges!.every(e => e.sections?.length === 1), key).toBe(true);
      const back = result.edges![2].sections![0];
      const start = result.children!.find(n => n.id === 'Z')!;
      const end = result.children!.find(n => n.id === target)!;
      if (direction === 'DOWN' || direction === 'UP') {
        expect(back.startPoint.x, key).toBeCloseTo(start.x!);
        expect(back.endPoint.x, key).toBeCloseTo(end.x!);
      } else {
        expect(back.startPoint.y, key).toBeCloseTo(start.y! + start.height!);
        expect(back.endPoint.y, key).toBeCloseTo(end.y! + end.height!);
      }
      tested++;
    }
  }
  expect(index).toBe(466);
  expect(tested).toBe(direction === 'DOWN' || direction === 'RIGHT' ? 117 : 116);
}, 60000);

it.each(['DOWN','UP','RIGHT','LEFT'])('aligns the middle arm of unequal splits and joins in %s', async direction => {
  const engine = new MermaidElk();
  const vertical = direction === 'DOWN' || direction === 'UP';
  for (const reverse of [false,true]) {
    for (const size of [3,5,7]) {
      const arms = 'FGHIJKL'.slice(0,size);
      const pairs = [...'ABCD'].map(id => id+'E').concat([...arms].map(id => 'E'+id));
      const input = graph(direction, reverse ? pairs.map(([a,b]) => b+a) : pairs);
      Object.assign(input.layoutOptions!, {
        'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
        'elk.layered.nodePlacement.bk.fixedAlignment': 'BALANCED',
        'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
        'spacing.baseValue': '40',
      });
      input.children = [...'ABCDE'+arms].map(id => ({
        id, width: 148 + (vertical && id === arms.at(-1) ? 11 : 0),
        height: 40 + (!vertical && id === arms.at(-1) ? 13 : 0),
      }));
      const result = await engine.layout(input);
      const middle = result.edges![4 + Math.floor(size / 2)];
      expect.soft(middle.sections![0].bendPoints ?? [], middle.id).toEqual([]);
    }
  }
});
