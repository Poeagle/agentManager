// Use the extensionless entry here to bypass the exact alias for Mermaid's import.
import ELK, { type ElkNode, type ElkLayoutArguments } from 'elkjs/lib/elk.bundled';

// A pair of routes crossing a group boundary can be closer together at the
// card than at the frame. Center the pair at ELK's port spacing so the router
// can take both lines straight through the frame without a small dogleg.
function alignGroupedPairs(graph: ElkNode) {
  const connections = new Map<string, number>();
  for (const edge of graph.edges ?? []) {
    for (const id of [...edge.sources, ...edge.targets]) {
      connections.set(id, (connections.get(id) ?? 0) + 1);
    }
  }
  // In multi-card groups ELK needs freedom to route around neighboring cards.
  const visit = (group: ElkNode) => {
    const children = group.children;
    if (!children?.length) return;
    const card = children[0];
    if (children.length === 1 && !card.children?.length && !card.ports?.length
      && connections.get(card.id) === 2) {
      card.layoutOptions = { 'elk.portAlignment.default': 'CENTER', ...card.layoutOptions };
    }
    children.forEach(visit);
  };
  graph.children?.forEach(visit);
}

export default class MermaidElk {
  private readonly engine = new ELK();

  async layout(graph: ElkNode, options?: ElkLayoutArguments) {
    const { children, edges } = graph;
    if (!children?.length || !edges?.some(edge => edge.id.startsWith('L_'))
      || children.some(node => node.ports?.length)) {
      return this.engine.layout(graph, options);
    }
    if (children.some(node => node.children?.length)) {
      alignGroupedPairs(graph);
      return this.engine.layout(graph, options);
    }

    // Let ELK break cycles and assign layers. Only feedback edges in flat
    // flowcharts prefer side ports. ELK owns all coordinates and bends.
    const direction = graph.layoutOptions?.['elk.direction'];
    const horizontal = direction === 'RIGHT' || direction === 'LEFT';
    const reverse = direction === 'UP' || direction === 'LEFT';
    graph.layoutOptions = {
      ...graph.layoutOptions,
      // Balanced BK averages four placements. Unequal sibling sizes can then
      // move a central port a few pixels off axis, forcing two tiny turns.
      'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
      'elk.spacing.portsSurrounding': '[top=0,left=0,bottom=0,right=0]',
      'elk.layered.unnecessaryBendpoints': 'false',
      'elk.spacing.edgeNode': '36',
      'elk.spacing.edgeEdge': '20',
      'elk.layered.spacing.edgeNodeBetweenLayers': '22',
      'elk.layered.spacing.edgeEdgeBetweenLayers': '20',
    };
    // elkjs mutates its input, including sections and labels. Keep the
    // original graph clean for the optional pass with port constraints.
    const result = await this.engine.layout({
      ...graph,
      children: children.map(node => ({ ...node })),
      edges: edges.map(edge => ({ ...edge, labels: edge.labels?.map(label => ({ ...label })) })),
    }, options);
    const positions = new Map((result.children ?? []).map(node => [node.id, node]));
    const nodes = new Map(children.map(node => [node.id, node]));
    const port = (node: ElkNode, id: string) => {
      node.layoutOptions = { ...node.layoutOptions, 'elk.portConstraints': 'FIXED_SIDE' };
      (node.ports ??= []).push({ id, width: 0, height: 0, layoutOptions: {
        'elk.port.side': horizontal ? 'SOUTH' : 'WEST',
      } });
      return id;
    };
    const connections = new Map<string, {sources: string[]; targets: string[]}>();
    for (const edge of edges) {
      const from = nodes.get(edge.sources[0]), to = nodes.get(edge.targets[0]);
      if (!from || !to || from === to) continue;
      const a = positions.get(reverse ? to.id : from.id)!;
      const b = positions.get(reverse ? from.id : to.id)!;
      if (horizontal ? a.x! < b.x! + b.width! : a.y! < b.y! + b.height!) continue;
      connections.set(edge.id, { sources: edge.sources, targets: edge.targets });
      edge.sources = [port(from, edge.id + ':out')];
      edge.targets = [port(to, edge.id + ':in')];
    }
    if (!connections.size) return result;
    const constrained = await this.engine.layout(graph, options);
    // Mermaid looks up nodes by endpoint ID, even for edges bound to ports.
    for (const edge of constrained.edges ?? []) Object.assign(edge, connections.get(edge.id));
    return constrained;
  }
}
