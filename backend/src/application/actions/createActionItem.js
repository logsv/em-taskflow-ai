/** Creates one action item the owner wrote or confirmed. All or nothing: a failed save throws. */
import { randomUUID } from 'node:crypto';
import databaseService from '../../db/postgres.js';
import { mapActionItemRow } from '../../db/rowMappers.js';
import { validateNewActionItem } from '../../domain/actionItems.js';

export async function createActionItem(input) {
  const { dueDate, source, ...item } = validateNewActionItem(input);
  return databaseService.withTransaction(async (client) => {
    // `act_manual_` is not a prefix any audit closes, so only the owner can complete it.
    const saved = await databaseService.upsertActionItemWith(client, {
      ...item, id: `act_manual_${randomUUID()}`, externalReference: { source },
    });
    if (!dueDate) return saved;
    const res = await client.query('UPDATE em_action_items SET due_date = $1 WHERE id = $2 RETURNING *', [dueDate, saved.id]);
    return mapActionItemRow(res.rows[0]);
  });
}
