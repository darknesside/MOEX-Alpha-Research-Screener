import { eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { screenerSettings } from '../db/schema.ts';

const SETTINGS_ROW_ID = 1;

export interface ScreenerSettings {
  includeArchivedStrategies: boolean;
}

export async function getScreenerSettings(): Promise<ScreenerSettings> {
  await db.insert(screenerSettings)
    .values({ id: SETTINGS_ROW_ID, includeArchivedStrategies: false })
    .onConflictDoNothing();

  const [row] = await db.select()
    .from(screenerSettings)
    .where(eq(screenerSettings.id, SETTINGS_ROW_ID))
    .limit(1);

  return { includeArchivedStrategies: row?.includeArchivedStrategies ?? false };
}

export async function updateScreenerSettings(
  input: ScreenerSettings
): Promise<ScreenerSettings> {
  const [row] = await db.insert(screenerSettings)
    .values({
      id: SETTINGS_ROW_ID,
      includeArchivedStrategies: input.includeArchivedStrategies,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: screenerSettings.id,
      set: {
        includeArchivedStrategies: input.includeArchivedStrategies,
        updatedAt: new Date(),
      },
    })
    .returning();

  return { includeArchivedStrategies: row?.includeArchivedStrategies ?? input.includeArchivedStrategies };
}
