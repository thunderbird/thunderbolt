/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * Org policies: each key, its type and its default. A policy row stores an override as text; a
 * missing row reads as the default. The policies hide UI only; the server refuses nothing by them.
 */

const booleanValues: Record<string, boolean> = { true: true, false: false }

const booleanPolicy = (defaultValue: boolean) => ({
  default: defaultValue,
  parse: (raw: string): boolean | undefined => (Object.hasOwn(booleanValues, raw) ? booleanValues[raw] : undefined),
  serialize: (value: boolean) => String(value),
})

/** Every org policy: its default, how its stored text parses, and how a value is stored. */
const orgPolicyRegistry = {
  personal_models_allowed: booleanPolicy(true),
  personal_agents_allowed: booleanPolicy(true),
  builtin_agent_allowed: booleanPolicy(true),
  member_usage_visible: booleanPolicy(false),
} as const

export type OrgPolicyKey = keyof typeof orgPolicyRegistry

/** Each policy's value, as its parser reads it (never undefined: a failed parse reads as the default). */
export type OrgPolicyValues = { [K in OrgPolicyKey]: NonNullable<ReturnType<(typeof orgPolicyRegistry)[K]['parse']>> }

/** Every policy key, in registry order. */
export const orgPolicyKeys = Object.keys(orgPolicyRegistry) as OrgPolicyKey[]

const isOrgPolicyKey = (key: string): key is OrgPolicyKey => Object.hasOwn(orgPolicyRegistry, key)

/** Every policy at its default: what a missing row, and every anonymous caller, reads. */
export const orgPolicyDefaults = Object.fromEntries(
  orgPolicyKeys.map((key) => [key, orgPolicyRegistry[key].default]),
) as OrgPolicyValues

/** Policy rows to values: a missing, unknown or unparsable row reads as the default. */
export const resolveOrgPolicies = (rows: { key: string; value: string }[]): OrgPolicyValues => {
  const values = { ...orgPolicyDefaults }
  for (const { key, value } of rows) {
    if (!isOrgPolicyKey(key)) {
      continue
    }
    const parsed = orgPolicyRegistry[key].parse(value)
    if (parsed !== undefined) {
      values[key] = parsed
    }
  }
  return values
}

/** A policy value as its row stores it. */
export const serializeOrgPolicy = <K extends OrgPolicyKey>(key: K, value: OrgPolicyValues[K]) =>
  orgPolicyRegistry[key].serialize(value)
