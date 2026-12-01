/** One project's waiting sessions, in the order the jobs arrived. */
export interface ProjectGroup<T> {
  projectName: string | null;
  jobs: T[];
}

/**
 * Groups waiting sessions by the project Paseo shows, keeping first-seen order. Jobs whose live
 * project could not be read are grouped together without a header, rather than being hidden.
 */
export function groupByProject<T extends { projectName: string | null }>(jobs: readonly T[]): ProjectGroup<T>[] {
  const groups = new Map<string, ProjectGroup<T>>();
  for (const job of jobs) {
    const key = job.projectName ?? "";
    const group = groups.get(key);
    if (group) group.jobs.push(job);
    else groups.set(key, { projectName: job.projectName, jobs: [job] });
  }
  return [...groups.values()];
}
