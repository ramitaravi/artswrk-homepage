/**
 * Rules for the artist home feed.
 *
 * Most artists outside New York have few or no jobs near them, so a new sign-up
 * could land on an empty feed. When fewer than MIN_LOCAL_JOBS local jobs come
 * back, the feed is topped up with dance competition PRO jobs, which hire from
 * all over.
 */

export const MIN_LOCAL_JOBS = 5;
export const MAX_COMPETITION_JOBS = 10;

type FeedJob = { id: number; company?: string | null; category?: string | null };

/** `category` is free text ("Dance Competition", "Dance Competition & Convention"). */
export function isCompetitionJob(job: Pick<FeedJob, "category">): boolean {
  return /competition/i.test(job.category ?? "");
}

/**
 * Reorder so each brand's first job comes before any brand's second. One
 * company often posts a run of near-identical dates, which would otherwise fill
 * the whole row with one logo. Order within a brand, and of the brands, is kept.
 */
export function spreadByCompany<T extends FeedJob>(jobs: T[]): T[] {
  const groups = new Map<string, T[]>();
  for (const job of jobs) {
    const key = job.company?.trim().toLowerCase() || `job-${job.id}`;
    const group = groups.get(key);
    if (group) group.push(job);
    else groups.set(key, [job]);
  }
  const out: T[] = [];
  for (let round = 0; out.length < jobs.length; round++) {
    for (const group of groups.values()) {
      if (round < group.length) out.push(group[round]);
    }
  }
  return out;
}

/** Competition jobs to add under the local ones; empty when there are enough local jobs. */
export function competitionTopUp<T extends FeedJob>(
  proJobs: T[],
  localJobCount: number,
  /** Jobs already on the page (the PRO row), so nothing shows twice. */
  alreadyShownIds: ReadonlySet<number> = new Set(),
): T[] {
  if (localJobCount >= MIN_LOCAL_JOBS) return [];
  return spreadByCompany(
    proJobs.filter((job) => isCompetitionJob(job) && !alreadyShownIds.has(job.id)),
  ).slice(0, MAX_COMPETITION_JOBS);
}

type ProJobFields = {
  company: string | null;
  logo: string | null;
  budget: string | null;
  description: string | null;
};

/**
 * What a viewer gets back from the PRO jobs list. Signed-in artists see who is
 * hiring (the brand is the reason to upgrade); pay, the full description and
 * applying stay PRO-only. Logged-out visitors don't see the brand either.
 */
export function visibleProJob<T extends ProJobFields>(
  job: T,
  viewer: { signedIn: boolean; isPro: boolean },
): T & { locked?: true } {
  if (viewer.isPro) return job;
  return {
    ...job,
    company: viewer.signedIn ? job.company : null,
    logo: viewer.signedIn ? job.logo : null,
    budget: null,
    description: null,
    locked: true,
  };
}
