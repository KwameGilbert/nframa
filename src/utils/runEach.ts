import { createLogger } from "../config/logger.js";

const logger = createLogger("cron");

let stopping = false;

// Called when the process is told to stop: runEach starts no new item, and the ones under way finish.
export function stopStartingItems(): void {
  stopping = true;
}

// Runs handle on every item, at most `atOnce` at a time. An item that fails is logged and doesn't stop the rest.
// Returns how many items gave each answer; "" (nothing happened) isn't counted, and the failed ones count as "failed".
export async function runEach<T extends { id: string }>(
  items: T[],
  atOnce: number,
  handle: (item: T) => Promise<string>,
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const queue = items.values();
  const work = async () => {
    for (const item of queue) {
      if (stopping) return;
      const answer = await handle(item).catch((err: unknown) => {
        logger.warn({ err, itemId: item.id }, "A background job couldn't handle an item");
        return "failed";
      });
      if (answer) counts[answer] = (counts[answer] ?? 0) + 1;
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, work));
  return counts;
}
