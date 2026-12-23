/**
 * Rebuild a teacher's program summary columns from ALL their licenses, so the
 * certification import and the faculty import can each own their own
 * licenses without overwriting the other's.
 */
import type { Connection } from "mysql2/promise";

export async function recomputePrograms(c: Connection, teacherIds: number[]): Promise<void> {
  if (!teacherIds.length) return;
  await c.query(
    `UPDATE certified_teachers ct
     JOIN (
       SELECT teacherId,
         GROUP_CONCAT(DISTINCT program ORDER BY program) AS p,
         GROUP_CONCAT(DISTINCT CASE WHEN LOWER(TRIM(status)) IN ('active','first year free','grandfathered') THEN program END ORDER BY program) AS cp,
         MIN(CASE LOWER(TRIM(status))
           WHEN 'active' THEN 0 WHEN 'first year free' THEN 1 WHEN 'grandfathered' THEN 2
           WHEN 'check agreement' THEN 3 WHEN 'min age' THEN 4 WHEN 'expired' THEN 5
           WHEN 'cancelled' THEN 6 ELSE 7 END) AS r
       FROM certified_licenses WHERE teacherId IN (?) GROUP BY teacherId
     ) x ON x.teacherId = ct.id
     SET ct.programs = x.p, ct.currentPrograms = x.cp, ct.isCurrent = (x.cp IS NOT NULL), ct.statusRank = x.r`,
    [teacherIds],
  );
}
