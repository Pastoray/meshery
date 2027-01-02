import { describe, expect, it } from 'vitest';
import {
  ExpectedResource,
  LiveResource,
  TutorialStep,
  analyzeDesign,
  checkResources,
  evaluateRecovery,
  extractExpectedResources,
  suggestRecovery,
  validateEnvironment,
} from './environmentRecovery';

const ns: ExpectedResource = { kind: 'Namespace', name: 'demo' };
const deploy: ExpectedResource = { kind: 'Deployment', name: 'web', namespace: 'demo' };
const svc: ExpectedResource = { kind: 'Service', name: 'web', namespace: 'demo' };
const expected = [ns, deploy, svc];

const live = (kind: string, name: string, namespace?: string, phase?: string): LiveResource => ({
  kind,
  metadata: { name, namespace },
  status: phase ? { phase } : null,
});

const steps: TutorialStep[] = [
  { id: 'ns', title: 'Create namespace', requires: [ns] },
  { id: 'deploy', title: 'Deployment configuration', requires: [deploy] },
  { id: 'svc', title: 'Service creation', requires: [svc] },
  { id: 'verify', title: 'Application verification', requires: [deploy, svc] },
];

describe('extractExpectedResources', () => {
  it('reads kind, name and namespace from design components and dedupes', () => {
    const design = {
      components: [
        {
          displayName: 'ignored',
          component: { kind: 'Deployment' },
          configuration: { metadata: { name: 'web', namespace: 'demo' } },
        },
        {
          component: { kind: 'Deployment' },
          configuration: { metadata: { name: 'web', namespace: 'demo' } },
        },
        { displayName: 'demo', component: { kind: 'Namespace' } },
        { displayName: 'no-kind', component: {} },
        { component: { kind: 'Service' } },
      ],
    };
    expect(extractExpectedResources(design)).toEqual([deploy, ns]);
  });

  it('only falls back to displayName when it is a valid resource name', () => {
    const component = (displayName: string) => ({ displayName, component: { kind: 'Service' } });
    expect(
      extractExpectedResources({
        components: [
          component('My Web Service'),
          component('Web'),
          component('web_svc'),
          component('-web'),
          component('api..v1'),
          component(`${'a'.repeat(64)}.v1`),
          component('a'.repeat(254)),
          component('web-svc.v1'),
        ],
      }),
    ).toEqual([{ kind: 'Service', name: 'web-svc.v1' }]);
  });

  it('prefers metadata.name over a valid displayName', () => {
    const design = {
      components: [
        {
          displayName: 'label',
          component: { kind: 'Service' },
          configuration: { metadata: { name: 'real-name' } },
        },
      ],
    };
    expect(extractExpectedResources(design)).toEqual([{ kind: 'Service', name: 'real-name' }]);
  });

  it.each([null, undefined, {}, { components: 'x' }])('returns [] for %j', (design) => {
    expect(extractExpectedResources(design)).toEqual([]);
  });
});

describe('analyzeDesign: annotations', () => {
  it('ignores annotation components, neither extracting nor reporting them', () => {
    const { resources, skipped } = analyzeDesign({
      components: [
        // An annotation with a kind and a usable name must not become an expected resource.
        {
          displayName: 'containers',
          metadata: { isAnnotation: true },
          component: { kind: 'Container' },
          configuration: { metadata: { name: 'containers.0' } },
        },
        // An annotation with no usable name must not be reported as skipped either.
        {
          displayName: 'My Note',
          metadata: { isAnnotation: true },
          component: { kind: 'Note' },
        },
        {
          displayName: 'web',
          metadata: { isAnnotation: false },
          component: { kind: 'Service' },
        },
      ],
    });
    expect(resources).toEqual([{ kind: 'Service', name: 'web' }]);
    expect(skipped).toEqual([]);
  });

  it('does not suggest a redeploy for an annotation that was never deployed', () => {
    const { resources, skipped } = analyzeDesign({
      components: [
        { displayName: 'demo', component: { kind: 'Namespace' } },
        {
          displayName: 'containers',
          metadata: { isAnnotation: true },
          component: { kind: 'Container' },
          configuration: { metadata: { name: 'containers.0' } },
        },
      ],
    });
    const report = validateEnvironment({
      reachability: 'reachable',
      expected: resources,
      live: [live('Namespace', 'demo')],
      skipped,
    });
    expect(report.status).toBe('ready');
    expect(suggestRecovery(report)).toEqual([]);
  });
});

describe('analyzeDesign: malformed input', () => {
  const named = (overrides: Record<string, unknown>) => ({
    displayName: 'web',
    component: { kind: 'Service' },
    configuration: { metadata: { name: 'web' } },
    ...overrides,
  });

  it('does not throw on malformed fields and keeps valid components', () => {
    const design = {
      components: [
        named({ displayName: ['web'], configuration: {} }),
        named({ component: { kind: 42 } }),
        named({ component: { kind: { nested: true } } }),
        named({ configuration: { metadata: { name: 123 } } }),
        named({ configuration: { metadata: { name: 'web', namespace: 7 } } }),
        named({ configuration: { metadata: { name: 'ok', namespace: 'demo' } } }),
        null,
        'not an object',
        42,
        [],
      ],
    };
    expect(() => analyzeDesign(design)).not.toThrow();
    expect(analyzeDesign(design).resources).toEqual([
      { kind: 'Service', name: 'ok', namespace: 'demo' },
    ]);
  });

  it('reports components with a malformed kind, name or namespace as skipped', () => {
    const { skipped } = analyzeDesign({
      components: [
        named({ component: { kind: 42 } }),
        named({ configuration: { metadata: { name: 123 } } }),
        named({ configuration: { metadata: { name: 'web', namespace: 7 } } }),
      ],
    });
    // A malformed kind has no kind to report; the others keep theirs.
    expect(skipped).toEqual([
      { displayName: 'web' },
      { kind: 'Service', displayName: 'web' },
      { kind: 'Service', displayName: 'web' },
    ]);
  });

  it('does not fall back to displayName when metadata.name is malformed', () => {
    const { resources, skipped } = analyzeDesign({
      components: [named({ configuration: { metadata: { name: 123 } } })],
    });
    expect(resources).toEqual([]);
    expect(skipped).toHaveLength(1);
  });

  it('ignores a non-string displayName but still uses metadata.name', () => {
    const { resources, skipped } = analyzeDesign({
      components: [named({ displayName: ['web'], configuration: { metadata: { name: 'real' } } })],
    });
    expect(resources).toEqual([{ kind: 'Service', name: 'real' }]);
    expect(skipped).toEqual([]);
  });

  it('does not throw on malformed live resources', () => {
    const malformed = [
      { kind: 42, metadata: { name: 'web', namespace: 'demo' } },
      { kind: 'Deployment', metadata: { name: 'web', namespace: 5 } },
      { kind: 'Deployment', metadata: null },
    ] as unknown as LiveResource[];
    expect(() => checkResources([deploy, ns], malformed)).not.toThrow();
    expect(checkResources([deploy], malformed)[0].state).toBe('missing');
  });

  it('treats an omitted namespace and "default" as the same resource when deduplicating', () => {
    const { resources } = analyzeDesign({
      components: [
        named({ configuration: { metadata: { name: 'web' } } }),
        named({ configuration: { metadata: { name: 'web', namespace: 'default' } } }),
      ],
    });
    expect(resources).toHaveLength(1);
  });
});

describe('analyzeDesign', () => {
  it('reports components that have a kind but no usable name as skipped', () => {
    const { resources, skipped } = analyzeDesign({
      components: [
        { displayName: 'My Web Service', component: { kind: 'Service' } },
        { component: { kind: 'Deployment' } },
        { displayName: 'no-kind', component: {} },
        { displayName: 'ok', component: { kind: 'Namespace' } },
      ],
    });
    expect(resources).toEqual([{ kind: 'Namespace', name: 'ok' }]);
    expect(skipped).toEqual([
      { kind: 'Service', displayName: 'My Web Service' },
      { kind: 'Deployment' },
    ]);
  });

  it('returns nothing skipped for a fully named design or an empty input', () => {
    expect(
      analyzeDesign({ components: [{ displayName: 'demo', component: { kind: 'Namespace' } }] })
        .skipped,
    ).toEqual([]);
    expect(analyzeDesign(null)).toEqual({ resources: [], skipped: [] });
  });
});

describe('checkResources', () => {
  it('classifies available, missing and unhealthy', () => {
    const checks = checkResources(expected, [
      live('Namespace', 'demo'),
      live('Deployment', 'web', 'demo', 'Failed'),
    ]);
    expect(checks.map((c) => c.state)).toEqual(['available', 'unhealthy', 'missing']);
  });

  it('matches kind case-insensitively and cluster-scoped resources in any namespace', () => {
    expect(checkResources([ns], [live('namespace', 'demo')])[0].state).toBe('available');
  });

  it('does not match the same name in another namespace', () => {
    expect(checkResources([deploy], [live('Deployment', 'web', 'other')])[0].state).toBe('missing');
  });

  it('treats an omitted namespace as default for namespaced resources', () => {
    const defaultDeployment = { kind: 'Deployment', name: 'web' };
    expect(checkResources([defaultDeployment], [live('Deployment', 'web', 'other')])[0].state).toBe(
      'missing',
    );
    expect(
      checkResources([defaultDeployment], [live('Deployment', 'web', 'default')])[0].state,
    ).toBe('available');
  });

  it('treats a resource as available when any duplicate is healthy', () => {
    const checks = checkResources(
      [deploy],
      [live('Deployment', 'web', 'demo', 'Failed'), live('Deployment', 'web', 'demo', 'Running')],
    );
    expect(checks[0].state).toBe('available');
  });

  it('counts a present resource as available when it has no phase or is Pending', () => {
    const checks = checkResources(
      [deploy, { kind: 'Pod', name: 'p', namespace: 'demo' }],
      [live('Deployment', 'web', 'demo'), live('Pod', 'p', 'demo', 'Pending')],
    );
    expect(checks.map((c) => c.state)).toEqual(['available', 'available']);
  });

  it('reads the phase from a JSON-string status.attribute', () => {
    const podExpected = [{ kind: 'Pod', name: 'p', namespace: 'demo' }];
    const withAttribute = (attribute: string): LiveResource => ({
      kind: 'Pod',
      metadata: { name: 'p', namespace: 'demo' },
      status: { attribute },
    });
    expect(checkResources(podExpected, [withAttribute('{"phase":"Failed"}')])[0].state).toBe(
      'unhealthy',
    );
    expect(checkResources(podExpected, [withAttribute('{"phase":"Running"}')])[0].state).toBe(
      'available',
    );
    // Malformed or non-object attributes are ignored rather than throwing.
    expect(checkResources(podExpected, [withAttribute('not json')])[0].state).toBe('available');
    expect(checkResources(podExpected, [withAttribute('42')])[0].state).toBe('available');
    expect(checkResources(podExpected, [withAttribute('null')])[0].state).toBe('available');
  });

  it('prefers status.phase over status.attribute', () => {
    const r: LiveResource = {
      kind: 'Pod',
      metadata: { name: 'p', namespace: 'demo' },
      status: { phase: 'Running', attribute: '{"phase":"Failed"}' },
    };
    expect(checkResources([{ kind: 'Pod', name: 'p', namespace: 'demo' }], [r])[0].state).toBe(
      'available',
    );
  });

  it('reads the phase from status.attribute too', () => {
    const r: LiveResource = {
      kind: 'Pod',
      metadata: { name: 'p', namespace: 'demo' },
      status: { attribute: { phase: 'Failed' } },
    };
    expect(checkResources([{ kind: 'Pod', name: 'p', namespace: 'demo' }], [r])[0].state).toBe(
      'unhealthy',
    );
  });
});

describe('validateEnvironment', () => {
  it('reports an unreachable cluster without blaming individual resources', () => {
    const report = validateEnvironment({ reachability: 'unreachable', expected, live: [], steps });
    expect(report.status).toBe('environment-unavailable');
    expect(report.problems).toEqual([]);
    expect(report.affectedSteps).toEqual([]);
  });

  it('is ready when everything is present', () => {
    const report = validateEnvironment({
      reachability: 'reachable',
      expected,
      live: [
        live('Namespace', 'demo'),
        live('Deployment', 'web', 'demo'),
        live('Service', 'web', 'demo'),
      ],
      steps,
    });
    expect(report.status).toBe('ready');
    expect(report.affectedSteps).toEqual([]);
  });

  it('is partial and lists the affected steps when only some resources are missing', () => {
    const report = validateEnvironment({
      reachability: 'reachable',
      expected,
      live: [live('Namespace', 'demo')],
      steps,
    });
    expect(report.status).toBe('partial');
    expect(report.affectedSteps.map((s) => s.id)).toEqual(['deploy', 'svc', 'verify']);
  });

  it('is empty when the cluster is reachable but nothing expected exists', () => {
    const report = validateEnvironment({ reachability: 'reachable', expected, live: [], steps });
    expect(report.status).toBe('empty');
    expect(report.affectedSteps).toHaveLength(4);
  });

  it('still validates when reachability is unknown', () => {
    const report = validateEnvironment({ reachability: 'unknown', expected: [ns], live: [] });
    expect(report.status).toBe('empty');
  });

  it('marks the report incomplete when components were skipped, even if ready', () => {
    const skipped = [{ kind: 'Service', displayName: 'My Web Service' }];
    const report = validateEnvironment({
      reachability: 'reachable',
      expected: [ns],
      live: [live('Namespace', 'demo')],
      skipped,
    });
    expect(report.status).toBe('ready');
    expect(report.complete).toBe(false);
    expect(report.skipped).toEqual(skipped);
  });

  it('is complete when nothing was skipped, and keeps skips when unreachable', () => {
    expect(
      validateEnvironment({ reachability: 'reachable', expected: [], live: [] }).complete,
    ).toBe(true);
    const skipped = [{ kind: 'Service' }];
    const unreachable = validateEnvironment({
      reachability: 'unreachable',
      expected,
      live: [],
      skipped,
    });
    expect(unreachable.complete).toBe(false);
    expect(unreachable.skipped).toEqual(skipped);
  });

  it('is ready for a design that expects nothing', () => {
    expect(validateEnvironment({ reachability: 'reachable', expected: [], live: [] }).status).toBe(
      'ready',
    );
  });
});

describe('validateEnvironment: tutorial step requirements', () => {
  const liveAll = [
    live('Namespace', 'demo'),
    live('Deployment', 'web', 'demo'),
    live('Service', 'web', 'demo'),
  ];
  const configMap: ExpectedResource = { kind: 'ConfigMap', name: 'app-config', namespace: 'demo' };

  it('checks a step requirement that is not part of the design', () => {
    const report = validateEnvironment({
      reachability: 'reachable',
      expected,
      live: liveAll,
      steps: [{ id: 'cfg', title: 'Create the config', requires: [configMap] }],
    });
    expect(report.status).toBe('partial');
    expect(report.problems.map((p) => [p.resource.name, p.origin])).toEqual([
      ['app-config', 'tutorial'],
    ]);
    expect(report.affectedSteps.map((s) => s.id)).toEqual(['cfg']);
  });

  it('is ready when a tutorial-only requirement exists', () => {
    const report = validateEnvironment({
      reachability: 'reachable',
      expected,
      live: [...liveAll, live('ConfigMap', 'app-config', 'demo')],
      steps: [{ id: 'cfg', title: 'Create the config', requires: [configMap] }],
    });
    expect(report.status).toBe('ready');
    expect(report.checks).toHaveLength(4);
  });

  it('does not list a tutorial-only resource under redeploy-design', () => {
    const report = validateEnvironment({
      reachability: 'reachable',
      expected,
      live: [live('Namespace', 'demo'), live('Deployment', 'web', 'demo')],
      steps: [{ id: 'cfg', title: 'Create the config', requires: [configMap] }],
    });
    const suggestions = suggestRecovery(report);
    expect(suggestions.find((s) => s.action === 'redeploy-design')?.resources).toEqual([svc]);
    expect(suggestions.find((s) => s.action === 'repeat-tutorial-step')).toEqual({
      action: 'repeat-tutorial-step',
      resources: [configMap],
      requiresConfirmation: false,
    });
  });

  it('suggests only repeating the step when just tutorial-only resources are missing', () => {
    const report = validateEnvironment({
      reachability: 'reachable',
      expected,
      live: liveAll,
      steps: [{ id: 'cfg', title: 'Create the config', requires: [configMap] }],
    });
    expect(suggestRecovery(report).map((s) => s.action)).toEqual([
      'repeat-tutorial-step',
      'retry-validation',
    ]);
  });

  it('counts a requirement that the design also has only once, as a design resource', () => {
    const report = validateEnvironment({
      reachability: 'reachable',
      expected,
      live: [],
      steps,
    });
    expect(report.checks).toHaveLength(3);
    expect(report.checks.every((c) => c.origin === 'design')).toBe(true);
  });

  describe('default namespace', () => {
    const designDeployment: ExpectedResource = { kind: 'Deployment', name: 'web' }; // no namespace
    const stepDeployment: ExpectedResource = {
      kind: 'Deployment',
      name: 'web',
      namespace: 'default',
    };

    it('marks a step affected when it names the default namespace and the design omits it', () => {
      const report = validateEnvironment({
        reachability: 'reachable',
        expected: [designDeployment],
        live: [],
        steps: [{ id: 'deploy', title: 'Deploy', requires: [stepDeployment] }],
      });
      expect(report.problems).toHaveLength(1);
      expect(report.affectedSteps.map((s) => s.id)).toEqual(['deploy']);
    });

    it('marks a step affected when the step omits the namespace and the design names default', () => {
      const report = validateEnvironment({
        reachability: 'reachable',
        expected: [stepDeployment],
        live: [],
        steps: [{ id: 'deploy', title: 'Deploy', requires: [designDeployment] }],
      });
      expect(report.affectedSteps.map((s) => s.id)).toEqual(['deploy']);
    });

    it('treats the two spellings as one resource instead of checking it twice', () => {
      const report = validateEnvironment({
        reachability: 'reachable',
        expected: [designDeployment],
        live: [],
        steps: [{ id: 'deploy', title: 'Deploy', requires: [stepDeployment] }],
      });
      expect(report.checks).toHaveLength(1);
      expect(report.checks[0].origin).toBe('design');
    });

    it('does not mark a step affected for the same name in another namespace', () => {
      const report = validateEnvironment({
        reachability: 'reachable',
        expected: [designDeployment],
        live: [live('Deployment', 'web', 'default')],
        steps: [
          {
            id: 'other',
            title: 'Other namespace',
            requires: [{ kind: 'Deployment', name: 'web', namespace: 'other' }],
          },
        ],
      });
      // The design's resource is fine; the step's resource in "other" is a separate, missing one.
      expect(report.problems.map((p) => p.resource.namespace)).toEqual(['other']);
      expect(report.affectedSteps.map((s) => s.id)).toEqual(['other']);
    });
  });
});

describe('suggestRecovery', () => {
  it('suggests waiting when the environment is unavailable', () => {
    const report = validateEnvironment({ reachability: 'unreachable', expected, live: [] });
    expect(suggestRecovery(report).map((s) => s.action)).toEqual([
      'wait-for-environment',
      'retry-validation',
    ]);
  });

  it('suggests nothing when ready', () => {
    const report = validateEnvironment({ reachability: 'reachable', expected: [], live: [] });
    expect(suggestRecovery(report)).toEqual([]);
  });

  it('requires confirmation to redeploy missing resources and never redeploys unhealthy ones', () => {
    const report = validateEnvironment({
      reachability: 'reachable',
      expected,
      live: [live('Namespace', 'demo'), live('Deployment', 'web', 'demo', 'Failed')],
    });
    const suggestions = suggestRecovery(report);
    const redeploy = suggestions.find((s) => s.action === 'redeploy-design');
    const review = suggestions.find((s) => s.action === 'review-unhealthy');
    expect(redeploy).toEqual({
      action: 'redeploy-design',
      resources: [svc],
      requiresConfirmation: true,
    });
    expect(review?.resources).toEqual([deploy]);
    expect(suggestions.at(-1)?.action).toBe('retry-validation');
  });
});

describe('evaluateRecovery', () => {
  const before = validateEnvironment({ reachability: 'reachable', expected, live: [] });
  const report = (
    liveResources: LiveResource[],
    reachability: 'reachable' | 'unreachable' = 'reachable',
  ) => validateEnvironment({ reachability, expected, live: liveResources });

  it('recovered when everything is back', () => {
    const after = report([
      live('Namespace', 'demo'),
      live('Deployment', 'web', 'demo'),
      live('Service', 'web', 'demo'),
    ]);
    expect(evaluateRecovery({ before, after })).toBe('recovered');
  });

  it('partially recovered when fewer problems remain', () => {
    expect(evaluateRecovery({ before, after: report([live('Namespace', 'demo')]) })).toBe(
      'partially-recovered',
    );
  });

  it('failed when nothing improved', () => {
    expect(evaluateRecovery({ before, after: report([]) })).toBe('recovery-failed');
  });

  describe('when the cluster was unreachable before recovery', () => {
    const unavailableBefore = validateEnvironment({
      reachability: 'unreachable',
      expected,
      live: [],
    });

    it('is partially recovered when the cluster is back and some resources exist', () => {
      expect(
        evaluateRecovery({ before: unavailableBefore, after: report([live('Namespace', 'demo')]) }),
      ).toBe('partially-recovered');
    });

    it('is recovered when everything is back', () => {
      const after = report([
        live('Namespace', 'demo'),
        live('Deployment', 'web', 'demo'),
        live('Service', 'web', 'demo'),
      ]);
      expect(evaluateRecovery({ before: unavailableBefore, after })).toBe('recovered');
    });

    it('failed when the cluster is back but nothing expected exists', () => {
      expect(evaluateRecovery({ before: unavailableBefore, after: report([]) })).toBe(
        'recovery-failed',
      );
    });

    it('stays environment unavailable when the cluster is still unreachable', () => {
      expect(
        evaluateRecovery({ before: unavailableBefore, after: report([], 'unreachable') }),
      ).toBe('environment-unavailable');
    });
  });

  it('environment unavailable when the cluster drops during recovery', () => {
    expect(evaluateRecovery({ before, after: report([], 'unreachable') })).toBe(
      'environment-unavailable',
    );
  });

  it('does not report recovery when ready validation is incomplete', () => {
    const after = validateEnvironment({
      reachability: 'reachable',
      expected,
      live: [
        live('Namespace', 'demo'),
        live('Deployment', 'web', 'demo'),
        live('Service', 'web', 'demo'),
      ],
      skipped: [{ kind: 'Pod' }],
    });
    expect(evaluateRecovery({ before, after })).toBe('partially-recovered');
    expect(evaluateRecovery({ before: after, after })).toBe('recovery-failed');
  });
});
