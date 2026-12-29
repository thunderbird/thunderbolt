/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * A2 — org escrow account relabelling. **Claim: an escrow envelope opens only
 * for the account it was written for, so a server cannot make the operator
 * recover one user's data while believing it is another's.**
 *
 * The operator tool looks every row up by `user_id`, and nothing but the
 * envelope can carry the account: the DEK keyring wraps bind only `key_id`, and
 * a cell's AAD is `table ‖ column ‖ row_id ‖ key_id`. So a server that copies
 * user A's escrow envelope, keyring and data rows under user B's id gets a
 * complete, self-consistent account labelled B. Before the hybrid 0x02 envelope
 * the operator, recovering "B" under a legal request, would decrypt A's data
 * and report it as B's. The 0x02 seal binds the user id into the AES-GCM
 * additional data (`orgEnvelopeAAD`), and the tool passes the `--user-id` it
 * was asked to recover, so the copied envelope fails its tag.
 *
 * Two assertions:
 *   1. recovering the copied row as B fails, and
 *   2. recovering the same row as A, from A's own rows, succeeds. (2) is what
 *      keeps (1) from passing just because recovery is broken.
 *
 * B only signs in: it has a user row but no envelope, keyring or tasks, so the
 * copies collide with nothing.
 *
 * Capability audit: A2 only — writes to `org_envelopes`, `wrapped_keys` and a
 * synced data table, all of which the server owns. No key material, no session
 * theft, no device access.
 *
 * Requires the PowerSync + Postgres harness, which runs the backend with
 * ORG_ESCROW_ENABLED and pins the test hybrid key into the frontend build. Run with:
 *   bash scripts/run-e2ee-powersync.sh attacks/org-escrow-relabel.spec.ts
 */

import { expect, test } from '../fixtures'
import { getTaskIds, sql, waitForNewEncryptedTasks, waitForOrgEnvelope, waitForUserId } from '../db'
import { completeFirstDeviceSetup, createE2eeEmail, createTask, enableTasks, loginViaConsumerOtp } from '../helpers'
import { escrowMismatchPattern, runEscrowDecrypt } from '../org-escrow-decrypt'

/** Run the offline operator decrypt tool for one cell; secrets go through the environment. */
/**
 * Copy one user's escrow envelope, keyring and a single task row under another
 * user id, in one transaction so the temp tables share a connection.
 */
const relabelAccountCopy = async (fromUserId: string, toUserId: string, taskId: string): Promise<void> => {
  await sql.begin(async (tx) => {
    await tx`INSERT INTO org_envelopes (user_id, wrapped_ak) SELECT ${toUserId}, wrapped_ak FROM org_envelopes WHERE user_id = ${fromUserId}`
    await tx`CREATE TEMP TABLE keyring_copy ON COMMIT DROP AS SELECT * FROM wrapped_keys WHERE user_id = ${fromUserId}`
    await tx`UPDATE keyring_copy SET user_id = ${toUserId}`
    await tx`INSERT INTO wrapped_keys SELECT * FROM keyring_copy`
    await tx`CREATE TEMP TABLE task_copy ON COMMIT DROP AS SELECT * FROM powersync.tasks WHERE id = ${taskId} AND user_id = ${fromUserId}`
    await tx`UPDATE task_copy SET user_id = ${toUserId}`
    await tx`INSERT INTO powersync.tasks SELECT * FROM task_copy`
  })
}

test.describe.serial('A2 — org escrow account relabelling', () => {
  test('a copied escrow envelope does not open under another user id', async ({ browser }) => {
    const contextA = await browser.newContext()
    const contextB = await browser.newContext()
    try {
      const taskText = `Escrow-relabel task ${crypto.randomUUID()}`

      const pageA = await contextA.newPage()
      const emailA = createE2eeEmail()
      await loginViaConsumerOtp(pageA, emailA)
      const userA = await waitForUserId(emailA)
      await completeFirstDeviceSetup(pageA)
      await waitForOrgEnvelope(userA)
      await enableTasks(pageA)
      const taskIdsBefore = await getTaskIds(userA)
      await createTask(pageA, taskText)
      const [row] = await waitForNewEncryptedTasks(userA, taskIdsBefore)

      const emailB = createE2eeEmail()
      await loginViaConsumerOtp(await contextB.newPage(), emailB)
      const userB = await waitForUserId(emailB)

      await relabelAccountCopy(userA, userB, row.id)
      const cell = { table: 'tasks', column: 'item', rowId: row.id }

      // 1. The relabelled copy must not open as B.
      await expect(runEscrowDecrypt({ ...cell, userId: userB })).rejects.toThrow(escrowMismatchPattern)

      // 2. The same row still opens as A, so (1) was the user-id binding.
      expect(await runEscrowDecrypt({ ...cell, userId: userA })).toContain(taskText)
    } finally {
      await contextA.close()
      await contextB.close()
    }
  })
})
