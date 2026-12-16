/**
 * Volgorderegels, op één plaats: wat de cursist als "op slot" ziet, dwingt de backend ook af.
 */

export type SequenceItem = { id: string; course_id: string; is_required: boolean; unlock_after_item_id: string | null };

/**
 * Welke items van een leertraject open zijn. Een cursus die al gestart is, blijft open. Met
 * unlock_after opent een item als die cursus af is; anders, bij is_sequential, als alle vorige
 * verplichte items af zijn. Bij een vrij traject zonder unlock_after is alles open.
 * `percentOf` geeft de cursusvoortgang, null als de cursus nog niet gestart is.
 */
export function programUnlocks(
  isSequential: boolean,
  items: SequenceItem[],
  percentOf: (courseId: string) => number | null,
  allItems: SequenceItem[] = items,
): Map<string, boolean> {
  const done = (courseId: string) => percentOf(courseId) === 100;
  const courseOfItem = new Map(allItems.map((i) => [i.id, i.course_id]));
  const result = new Map<string, boolean>();
  items.forEach((item, index) => {
    let open: boolean;
    if (percentOf(item.course_id) !== null) open = true;
    else if (item.unlock_after_item_id && courseOfItem.has(item.unlock_after_item_id)) open = done(courseOfItem.get(item.unlock_after_item_id)!);
    else if (isSequential) open = items.slice(0, index).every((prev) => !prev.is_required || done(prev.course_id));
    else open = true;
    result.set(item.id, open);
  });
  return result;
}

/**
 * Lessen die in een sequentiële cursus nog dicht zijn: een les opent als alle lessen ervoor
 * voltooid zijn. Een les die al gestart is en een inkijkles blijven open.
 * `lessons` staan in cursusvolgorde (module na module).
 */
export function sequentialLessonLocks(
  lessons: { id: string; is_preview: boolean }[],
  completed: (lessonId: string) => boolean,
  started: (lessonId: string) => boolean,
): Set<string> {
  const locked = new Set<string>();
  let allDoneSoFar = true;
  for (const l of lessons) {
    if (!allDoneSoFar && !l.is_preview && !started(l.id)) locked.add(l.id);
    if (!completed(l.id)) allDoneSoFar = false;
  }
  return locked;
}
