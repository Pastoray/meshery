/**
 * Tutorial-aware environment recovery: pure helpers (no I/O, no React).
 *
 * Compares the resources a saved Meshery design (and optionally a tutorial) expects with
 * the live state reported by MeshSync, and turns the difference into a status, the
 * affected tutorial steps and recovery suggestions. Fetching live state and redeploying
 * the design stay with the existing endpoints; this module only interprets their results.
 * See https://github.com/meshery/meshery/issues/22880
 */

export type ClusterReachability = 'reachable' | 'unreachable' | 'unknown';

/** A design component that cannot be checked: no usable object name, or a malformed field. */
export interface SkippedComponent {
  /** Absent when the design's `kind` field was malformed (not a string). */
  kind?: string;
  displayName?: string;
}

export interface DesignExtraction {
  resources: ExpectedResource[];
  /** Components that could not be turned into an expected resource. */
  skipped: SkippedComponent[];
}

export interface ExpectedResource {
  kind: string;
  name: string;
  /** Omitted for cluster-scoped resources; namespaced resources without one use the default. */
  namespace?: string;
}

/** The subset of a MeshSync resource this module reads. */
export interface LiveResource {
  kind?: string;
  metadata?: { name?: string; namespace?: string };
  // MeshSync may report `attribute` as an object or as a JSON-encoded string.
  status?: { phase?: string; attribute?: string | { phase?: string } | null } | null;
}

export interface TutorialStep {
  id: string;
  title: string;
  /**
   * Resources this step creates or depends on. Any that are not in the design are checked
   * too and reported as `tutorial` resources, since redeploying the design cannot create them.
   */
  requires: ExpectedResource[];
}

export type ResourceState = 'available' | 'missing' | 'unhealthy';

/** Where an expected resource comes from: the saved design, or only a tutorial step. */
export type ResourceOrigin = 'design' | 'tutorial';

export interface ResourceCheck {
  resource: ExpectedResource;
  state: ResourceState;
  origin: ResourceOrigin;
}

export type EnvironmentStatus =
  | 'environment-unavailable' // the cluster itself cannot be reached
  // Every expected resource (design, and tutorial step requirements) is present and not known
  // to be unhealthy. This means "present",
  // not "running": a resource with no reported phase, or a Pod still Pending, counts as
  // available. Only explicitly failing phases (see UNHEALTHY_PHASES) are flagged. It also
  // covers only the components that could be checked: see `ValidationReport.complete`.
  | 'ready'
  | 'partial' // some, but not all, expected resources are present and healthy
  | 'empty'; // the cluster is reachable but none of the expected resources are usable

export interface ValidationReport {
  status: EnvironmentStatus;
  checks: ResourceCheck[];
  /** Resources that are missing or unhealthy. */
  problems: ResourceCheck[];
  affectedSteps: TutorialStep[];
  /** Design components that could not be checked (see `analyzeDesign`). */
  skipped: SkippedComponent[];
  /** False when some design components were skipped, so `ready` covers only the rest. */
  complete: boolean;
}

export type RecoveryAction =
  | 'wait-for-environment'
  | 'redeploy-design'
  | 'repeat-tutorial-step'
  | 'review-unhealthy'
  | 'retry-validation';

export interface RecoverySuggestion {
  action: RecoveryAction;
  resources: ExpectedResource[];
  /** Redeploys change the cluster, so they must be confirmed by the user. */
  requiresConfirmation: boolean;
}

export type RecoveryOutcome =
  | 'recovered'
  | 'partially-recovered'
  | 'recovery-failed'
  | 'environment-unavailable';

const UNHEALTHY_PHASES = new Set(['failed', 'unknown', 'crashloopbackoff', 'error']);

const normalize = (value?: unknown) =>
  typeof value === 'string' ? value.trim().toLowerCase() : '';

const DNS_1123_LABEL_PATTERN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

const isValidResourceName = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 253 &&
  value.split('.').every((label) => label.length <= 63 && DNS_1123_LABEL_PATTERN.test(label));

/**
 * Identity of an expected resource: kind, namespace and name. An omitted namespace and
 * `default` are the same, so the design and a tutorial step can describe one resource in
 * either way.
 */
const identityKey = (r: ExpectedResource) =>
  `${normalize(r.kind)}/${normalize(r.namespace) || 'default'}/${r.name}`;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const isAbsent = (value: unknown) => value === undefined || value === null || value === '';

/**
 * Reads the expected resources out of a saved design. Duplicates are collapsed.
 *
 * The input is untrusted, so every field is type-checked here. Ignored entirely: annotation
 * components (`metadata.isAnnotation`, which are never deployed), components without a kind
 * (for example purely visual elements), and entries that are not objects. Reported in
 * `skipped` rather than silently dropped: components that have a kind but no usable name, and
 * components with a malformed `kind`, `metadata.name` or `metadata.namespace`.
 */
export function analyzeDesign(design: unknown): DesignExtraction {
  const components = asRecord(design)?.components;
  if (!Array.isArray(components)) return { resources: [], skipped: [] };

  const seen = new Set<string>();
  const result: ExpectedResource[] = [];
  const skipped: SkippedComponent[] = [];

  for (const raw of components) {
    const component = asRecord(raw);
    if (!component) continue;

    // Annotations are not deployed as Kubernetes resources; the UI separates them the same way.
    if (asRecord(component.metadata)?.isAnnotation) continue;

    const kind = asRecord(component.component)?.kind;
    if (isAbsent(kind)) continue;

    // displayName is a human label, not necessarily the object name, so it is only used as a
    // fallback when it is a valid Kubernetes resource name. Otherwise the component is skipped
    // rather than invented into an expected resource that could never match live state.
    const displayName =
      typeof component.displayName === 'string' ? component.displayName : undefined;
    const skip = (skippedKind?: string) =>
      skipped.push({
        ...(skippedKind ? { kind: skippedKind } : {}),
        ...(displayName ? { displayName } : {}),
      });

    if (typeof kind !== 'string') {
      skip();
      continue;
    }

    const metadata = asRecord(asRecord(component.configuration)?.metadata);
    const rawName = metadata?.name;
    const rawNamespace = metadata?.namespace;
    const malformed =
      (!isAbsent(rawName) && typeof rawName !== 'string') ||
      (!isAbsent(rawNamespace) && typeof rawNamespace !== 'string');
    if (malformed) {
      skip(kind);
      continue;
    }

    const name = isAbsent(rawName)
      ? isValidResourceName(displayName)
        ? displayName
        : undefined
      : (rawName as string);
    if (!name) {
      skip(kind);
      continue;
    }

    const resource: ExpectedResource = { kind, name };
    if (!isAbsent(rawNamespace)) resource.namespace = rawNamespace as string;

    const key = identityKey(resource);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(resource);
  }
  return { resources: result, skipped };
}

/** Convenience wrapper that returns only the resources; use `analyzeDesign` to see skips. */
export function extractExpectedResources(design: unknown): ExpectedResource[] {
  return analyzeDesign(design).resources;
}

/** Reads the phase from `status.phase`, or from `status.attribute` (object or JSON string). */
const getPhase = (live: LiveResource): string | undefined => {
  const status = live.status;
  if (!status) return undefined;
  if (typeof status.phase === 'string' && status.phase) return status.phase;

  let attribute = status.attribute;
  if (typeof attribute === 'string') {
    try {
      attribute = JSON.parse(attribute);
    } catch {
      return undefined;
    }
  }
  const phase = (attribute as { phase?: unknown } | null | undefined)?.phase;
  return typeof phase === 'string' ? phase : undefined;
};

const matches = (expected: ExpectedResource, live: LiveResource) => {
  if (normalize(live.kind) !== normalize(expected.kind)) return false;
  if (live.metadata?.name !== expected.name) return false;
  const liveNamespace = live.metadata?.namespace;
  if (expected.namespace) return normalize(liveNamespace) === normalize(expected.namespace);
  return liveNamespace ? normalize(liveNamespace) === 'default' : true;
};

/**
 * True only when the resource reports an explicitly failing phase. A missing phase or a
 * transient one such as Pending is not treated as unhealthy (see `EnvironmentStatus`).
 */
export function isUnhealthy(live: LiveResource): boolean {
  const phase = getPhase(live);
  return !!phase && UNHEALTHY_PHASES.has(normalize(phase));
}

/** Classifies each expected resource as available, missing or unhealthy. */
export function checkResources(
  expected: ExpectedResource[],
  live: LiveResource[],
  origin: ResourceOrigin = 'design',
): ResourceCheck[] {
  return expected.map((resource): ResourceCheck => {
    const found = live.filter((l) => matches(resource, l));
    if (found.length === 0) return { resource, state: 'missing', origin };
    // Healthy if any matching object is healthy: one stale duplicate should not flag the resource.
    return {
      resource,
      state: found.some((l) => !isUnhealthy(l)) ? 'available' : 'unhealthy',
      origin,
    };
  });
}

/**
 * Builds the validation report. An unreachable cluster is reported as such and is never
 * mistaken for individual missing resources (the live list is meaningless in that case).
 */
export function validateEnvironment(input: {
  reachability: ClusterReachability;
  expected: ExpectedResource[];
  live: LiveResource[];
  steps?: TutorialStep[];
  /** Components skipped during extraction, from `analyzeDesign(design).skipped`. */
  skipped?: SkippedComponent[];
}): ValidationReport {
  const { reachability, expected, live, steps = [], skipped = [] } = input;
  const complete = skipped.length === 0;

  if (reachability === 'unreachable') {
    return {
      status: 'environment-unavailable',
      checks: [],
      problems: [],
      affectedSteps: [],
      skipped,
      complete,
    };
  }

  // Check the design's resources plus any resource a tutorial step requires that the design
  // does not have. An omitted namespace and `default` count as the same resource.
  const seen = new Set<string>();
  const designResources = expected.filter((r) => {
    const key = identityKey(r);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const tutorialOnly: ExpectedResource[] = [];
  for (const step of steps) {
    for (const req of step.requires) {
      const key = identityKey(req);
      if (seen.has(key)) continue;
      seen.add(key);
      tutorialOnly.push(req);
    }
  }

  const checks = [
    ...checkResources(designResources, live, 'design'),
    ...checkResources(tutorialOnly, live, 'tutorial'),
  ];
  const problems = checks.filter((c) => c.state !== 'available');

  // A step is affected when any resource it requires is a problem. Requirements and problems
  // are compared by identity, so the default-namespace rule applies to both sides.
  const problemKeys = new Set(problems.map((p) => identityKey(p.resource)));
  const affectedSteps = steps.filter((step) =>
    step.requires.some((req) => problemKeys.has(identityKey(req))),
  );

  let status: EnvironmentStatus;
  if (problems.length === 0) status = 'ready';
  else if (problems.length === checks.length) status = 'empty';
  else status = 'partial';

  return { status, checks, problems, affectedSteps, skipped, complete };
}

/** Explicit, user-controlled recovery suggestions for a report. */
export function suggestRecovery(report: ValidationReport): RecoverySuggestion[] {
  if (report.status === 'environment-unavailable') {
    return [
      { action: 'wait-for-environment', resources: [], requiresConfirmation: false },
      { action: 'retry-validation', resources: [], requiresConfirmation: false },
    ];
  }
  if (report.status === 'ready') return [];

  const missingIn = (origin: ResourceOrigin) =>
    report.problems
      .filter((p) => p.state === 'missing' && p.origin === origin)
      .map((p) => p.resource);
  const missing = missingIn('design');
  const missingTutorialOnly = missingIn('tutorial');
  const unhealthy = report.problems.filter((p) => p.state === 'unhealthy').map((p) => p.resource);

  const suggestions: RecoverySuggestion[] = [];
  if (missing.length > 0) {
    suggestions.push({ action: 'redeploy-design', resources: missing, requiresConfirmation: true });
  }
  if (missingTutorialOnly.length > 0) {
    // Redeploying the design cannot create these, so the user has to repeat the tutorial step.
    suggestions.push({
      action: 'repeat-tutorial-step',
      resources: missingTutorialOnly,
      requiresConfirmation: false,
    });
  }
  if (unhealthy.length > 0) {
    // Never redeploy over something that exists: ask the user to review it first.
    suggestions.push({
      action: 'review-unhealthy',
      resources: unhealthy,
      requiresConfirmation: false,
    });
  }
  suggestions.push({ action: 'retry-validation', resources: [], requiresConfirmation: false });
  return suggestions;
}

/**
 * Judges a recovery attempt by validating again afterwards.
 * `before` is the report that prompted recovery, `after` the re-validation.
 */
export function evaluateRecovery(input: {
  before: ValidationReport;
  after: ValidationReport;
}): RecoveryOutcome {
  const { before, after } = input;

  if (after.status === 'environment-unavailable') return 'environment-unavailable';
  if (after.status === 'ready' && after.complete) return 'recovered';
  // An unavailable `before` report carries no problems by construction, so there is no
  // count to compare against. If the cluster is back and some resources can be checked,
  // that is progress. If nothing expected exists ('empty'), nothing was recovered.
  if (before.status === 'environment-unavailable') {
    return after.status === 'partial' || (after.status === 'ready' && after.checks.length > 0)
      ? 'partially-recovered'
      : 'recovery-failed';
  }
  // Otherwise progress is fewer problems than before.
  if (after.problems.length < before.problems.length) return 'partially-recovered';
  return 'recovery-failed';
}
