import type { PipelineDependency, PipelineJob } from './api';

export interface DagNodeLayout {
  column: number;
  job: PipelineJob;
  row: number;
  x: number;
  y: number;
}

export interface DagEdgeLayout {
  fromJobId: string;
  id: string;
  path: string;
  toJobId: string;
}

export interface DagLayout {
  columns: number;
  edges: DagEdgeLayout[];
  height: number;
  nodeHeight: number;
  nodeWidth: number;
  nodes: DagNodeLayout[];
  width: number;
}

const NODE_WIDTH = 220;
const NODE_HEIGHT = 76;
const COL_GAP = 72;
const ROW_GAP = 24;
const PADDING = 24;

/**
 * Computes deterministic topological columns and SVG cubic Bezier edges for a
 * pipeline's job dependency DAG.
 */
export const layoutPipelineDag = (
  jobs: PipelineJob[],
  dependencies: PipelineDependency[],
): DagLayout => {
  if (jobs.length === 0) {
    return {
      columns: 0,
      edges: [],
      height: 0,
      nodeHeight: NODE_HEIGHT,
      nodeWidth: NODE_WIDTH,
      nodes: [],
      width: 0,
    };
  }

  const byId = new Map(jobs.map((job) => [job.id, job]));
  const parents = new Map<string, string[]>();
  for (const job of jobs) {
    parents.set(job.id, []);
  }
  for (const dep of dependencies) {
    if (byId.has(dep.jobId) && byId.has(dep.dependsOnJobId)) {
      parents.get(dep.jobId)!.push(dep.dependsOnJobId);
    }
  }

  const memo = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (jobId: string): number => {
    const cached = memo.get(jobId);
    if (cached !== undefined) {
      return cached;
    }
    if (visiting.has(jobId)) {
      return 0;
    }
    visiting.add(jobId);
    const parentIds = parents.get(jobId) ?? [];
    let depth = 0;
    for (const parentId of parentIds) {
      depth = Math.max(depth, depthOf(parentId) + 1);
    }
    visiting.delete(jobId);
    memo.set(jobId, depth);
    return depth;
  };

  const columnsMap = new Map<number, PipelineJob[]>();
  let maxCol = 0;
  for (const job of jobs) {
    const col = depthOf(job.id);
    maxCol = Math.max(maxCol, col);
    const bucket = columnsMap.get(col) ?? [];
    bucket.push(job);
    columnsMap.set(col, bucket);
  }

  let maxRows = 1;
  for (const bucket of columnsMap.values()) {
    bucket.sort((a, b) => a.name.localeCompare(b.name));
    maxRows = Math.max(maxRows, bucket.length);
  }

  const nodes: DagNodeLayout[] = [];
  const nodeById = new Map<string, DagNodeLayout>();
  const totalHeight =
    PADDING * 2 + maxRows * NODE_HEIGHT + Math.max(0, maxRows - 1) * ROW_GAP;

  for (let col = 0; col <= maxCol; col += 1) {
    const bucket = columnsMap.get(col) ?? [];
    const colHeight =
      bucket.length * NODE_HEIGHT + Math.max(0, bucket.length - 1) * ROW_GAP;
    const offsetY = Math.round((totalHeight - colHeight) / 2);

    for (let row = 0; row < bucket.length; row += 1) {
      const job = bucket[row]!;
      const x = PADDING + col * (NODE_WIDTH + COL_GAP);
      const y = offsetY + row * (NODE_HEIGHT + ROW_GAP);
      const node: DagNodeLayout = { column: col, job, row, x, y };
      nodes.push(node);
      nodeById.set(job.id, node);
    }
  }

  const edges: DagEdgeLayout[] = [];
  for (const dep of dependencies) {
    const from = nodeById.get(dep.dependsOnJobId);
    const to = nodeById.get(dep.jobId);
    if (!from || !to) {
      continue;
    }
    const startX = from.x + NODE_WIDTH;
    const startY = from.y + NODE_HEIGHT / 2;
    const endX = to.x;
    const endY = to.y + NODE_HEIGHT / 2;
    const controlOffset = Math.max(32, (endX - startX) * 0.5);
    const path = `M ${startX} ${startY} C ${startX + controlOffset} ${startY}, ${endX - controlOffset} ${endY}, ${endX} ${endY}`;
    edges.push({
      fromJobId: from.job.id,
      id: `${from.job.id}->${to.job.id}`,
      path,
      toJobId: to.job.id,
    });
  }

  const columns = maxCol + 1;
  const width =
    PADDING * 2 + columns * NODE_WIDTH + Math.max(0, columns - 1) * COL_GAP;

  return {
    columns,
    edges,
    height: totalHeight,
    nodeHeight: NODE_HEIGHT,
    nodeWidth: NODE_WIDTH,
    nodes,
    width,
  };
};
