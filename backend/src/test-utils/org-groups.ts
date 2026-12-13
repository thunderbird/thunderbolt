/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import { identityConnection, localGroup, localGroupMember, scimGroup, scimGroupMember, scimUser } from '@/db/schema'
import { getCurrentOrganizationId } from '@/identity/current-organization'

/*
 * Group fixtures for the org resource tests: local groups, and SCIM groups on a connection as the
 * SCIM plugin writes them.
 */

/** A local group with the given members. */
export const seedLocalGroup = async (db: QueryableDatabase, id: string, membershipIds: string[] = []) => {
  const orgId = getCurrentOrganizationId()
  await db.insert(localGroup).values({ id, orgId, name: id })
  for (const membershipId of membershipIds) {
    await db.insert(localGroupMember).values({ id: crypto.randomUUID(), orgId, localGroupId: id, membershipId })
  }
}

/** A connection with a SCIM side; its plugin connection id is `scim-<id>`. */
export const seedScimConnection = (db: QueryableDatabase, id: string) =>
  db
    .insert(identityConnection)
    .values({ id, orgId: getCurrentOrganizationId(), name: id, scimConnectionId: `scim-${id}` })

/** A SCIM group on the connection, named after its id. */
export const seedScimGroup = async (db: QueryableDatabase, connectionId: string, groupId: string) => {
  const now = new Date()
  await db
    .insert(scimGroup)
    .values({
      id: groupId,
      connectionId: `scim-${connectionId}`,
      provisioningDomainId: getCurrentOrganizationId(),
      displayName: groupId,
      displayNameKey: groupId,
      orderKey: groupId,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
}

/** An active SCIM record for the user on the connection, in the group. Returns the SCIM user id. */
export const seedScimMembership = async (
  db: QueryableDatabase,
  connectionId: string,
  userId: string,
  groupId: string,
) => {
  const now = new Date()
  const key = crypto.randomUUID()
  const scimConnectionId = `scim-${connectionId}`
  const scimUserId = `scim-user-${key}`
  await db.insert(scimUser).values({
    id: scimUserId,
    connectionId: scimConnectionId,
    provisioningDomainId: getCurrentOrganizationId(),
    userId,
    connectionUserKey: key,
    userName: key,
    userNameKey: key,
    primaryEmail: `${key}@corp.test`,
    workEmailValueIndex: `${key}@corp.test`,
    emailValueIndex: `${key}@corp.test`,
    displayName: 'Member',
    formattedName: 'Member',
    serializedEmails: '[]',
    active: true,
    orderKey: key,
    createdAt: now,
    updatedAt: now,
  })
  await seedScimGroup(db, connectionId, groupId)
  await db.insert(scimGroupMember).values({
    id: crypto.randomUUID(),
    connectionId: scimConnectionId,
    groupId,
    scimUserId,
    membershipKey: key,
    createdAt: now,
  })
  return scimUserId
}
