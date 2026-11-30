/** Shared ground-truth capability shape helper (Discry 3.0, Track A Task A2).
 *
 * The canonical capability shape carries `endpoints: [{method, path}, …]` (index 0 =
 * primary). Legacy readers/fixtures (pre-3.0 ground truths, and validators/quiz tests that
 * haven't been migrated) still carry a single `method`/`path` pair plus an optional
 * `altPaths` array — `endpointsOf` normalizes either shape to the same array so callers
 * never branch on which era of ground truth they were handed.
 *
 * A4 (follow-up task) does the semantic rewrite of gradeRequest; this helper only adapts
 * the shape so 3.0's engine-side normalization doesn't break existing grading. */
export function endpointsOf(cap) {
  if (!cap) return [];
  const eps = cap.endpoints ?? [
    { method: cap.method, path: cap.path },
    ...(cap.altPaths ?? []).map((a) => ({ method: a.method, path: a.path })),
  ];
  return eps.filter((e) => e && e.method && e.path);
}
