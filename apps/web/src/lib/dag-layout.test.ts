import { describe, expect, test } from 'bun:test';

import type { PipelineJob } from './api';

import { layoutPipelineDag } from './dag-layout';

const makeJob = (id: string, name: string): PipelineJob => ({
  attempt: 1,
  finishedAt: null,
  id,
  name,
  queuedAt: null,
  requiredTags: ['os:linux'],
  startedAt: null,
  status: 'QUEUED',
});

describe('layoutPipelineDag', () => {
  test('returns an empty layout when there are no jobs', () => {
    const layout = layoutPipelineDag([], []);
    expect(layout.columns).toBe(0);
    expect(layout.nodes).toEqual([]);
    expect(layout.edges).toEqual([]);
  });

  test('assigns topological columns and SVG edges for a diamond DAG', () => {
    const jobs = [
      makeJob('j-deploy', 'deploy'),
      makeJob('j-test-b', 'test-b'),
      makeJob('j-build', 'build'),
      makeJob('j-test-a', 'test-a'),
    ];
    const dependencies = [
      { dependsOnJobId: 'j-build', jobId: 'j-test-a' },
      { dependsOnJobId: 'j-build', jobId: 'j-test-b' },
      { dependsOnJobId: 'j-test-a', jobId: 'j-deploy' },
      { dependsOnJobId: 'j-test-b', jobId: 'j-deploy' },
    ];

    const layout = layoutPipelineDag(jobs, dependencies);
    expect(layout.columns).toBe(3);
    expect(layout.edges).toHaveLength(4);

    const byName = new Map(layout.nodes.map((node) => [node.job.name, node]));
    expect(byName.get('build')?.column).toBe(0);
    expect(byName.get('test-a')?.column).toBe(1);
    expect(byName.get('test-b')?.column).toBe(1);
    expect(byName.get('deploy')?.column).toBe(2);

    // Column 1 is sorted alphabetically and nodes do not overlap vertically.
    expect(byName.get('test-a')!.y).toBeLessThan(byName.get('test-b')!.y);
    // All edges flow left-to-right with cubic Bezier syntax.
    for (const edge of layout.edges) {
      expect(edge.path).toMatch(/^M \d+ [\d.]+ C /);
    }
  });
});
