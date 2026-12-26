/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Navigate, Route, Routes } from 'react-router'
import { AgentsPage } from './screens/agents/agents-page'
import { AuditLogPage } from './screens/audit-log/audit-log-page'
import { BrandingPage } from './screens/branding/branding-page'
import { GroupsPage } from './screens/groups/groups-page'
import { MembersPage } from './screens/members/members-page'
import { OrgConnectionsPage } from './screens/org-connections/org-connections-page'
import { OrgModelsPage } from './screens/org-models/org-models-page'
import { OrgSkillsPage } from './screens/org-skills/org-skills-page'
import { SignInMethodsPage } from './screens/sign-in-methods/sign-in-methods-page'
import { adminPaths } from './admin-paths'

/** The admin screens, mounted at `/admin/*`. A detail panel is page state, never a nested route. */
const AdminRoutes = () => (
  <Routes>
    <Route index element={<Navigate to="members" replace />} />
    <Route path="members" element={<MembersPage />} />
    <Route path="groups" element={<GroupsPage />} />
    <Route path="agents" element={<AgentsPage />} />
    <Route path="thunderbolt/skills" element={<OrgSkillsPage />} />
    <Route path="thunderbolt/connections" element={<OrgConnectionsPage />} />
    <Route path="thunderbolt/models" element={<OrgModelsPage />} />
    <Route path="sign-in-methods" element={<SignInMethodsPage />} />
    <Route path="audit-log" element={<AuditLogPage />} />
    <Route path="branding" element={<BrandingPage />} />
    <Route path="*" element={<Navigate to={adminPaths.members} replace />} />
  </Routes>
)

export default AdminRoutes
