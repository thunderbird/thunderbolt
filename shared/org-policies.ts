/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * Org policies: each key, its type and its default. A policy row stores an override as text; a
 * missing row reads as the default. The boolean policies hide UI only; the server refuses nothing by them.
 * `default_model_id` picks the model `/config` names as the default.
 */

const booleanValues: Record<string, boolean> = { true: true, false: false }

type OrgPolicy<T> = {
  default: T
  /** The value a stored text means, or undefined when it is not one. */
  parse: (raw: string) => T | undefined
  serialize: (value: T) => string
}

/** Each policy's value type. */
export type OrgPolicyValues = {
  personal_models_allowed: boolean
  personal_agents_allowed: boolean
  builtin_agent_allowed: boolean
  default_model_id: string | null
}

const booleanPolicy = (defaultValue: boolean): OrgPolicy<boolean> => ({
  default: defaultValue,
  parse: (raw) => (Object.hasOwn(booleanValues, raw) ? booleanValues[raw] : undefined),
  serialize: String,
})

const modelIdPolicy = (): OrgPolicy<string | null> => ({
  default: null,
  parse: (raw) => raw || null,
  serialize: (value) => value ?? '',
})

/** Every org policy: its default, how its stored text parses, and how a value is stored. */
const orgPolicyRegistry: { [K in keyof OrgPolicyValues]: OrgPolicy<OrgPolicyValues[K]> } = {
  personal_models_allowed: booleanPolicy(true),
  personal_agents_allowed: booleanPolicy(true),
  builtin_agent_allowed: booleanPolicy(true),
  default_model_id: modelIdPolicy(),
}

export type OrgPolicyKey = keyof typeof orgPolicyRegistry

/** The policy keys whose value is a boolean (the switches). */
export type BooleanOrgPolicyKey = { [K in OrgPolicyKey]: OrgPolicyValues[K] extends boolean ? K : never }[OrgPolicyKey]

/** Every policy key, in registry order. */
export const orgPolicyKeys = Object.keys(orgPolicyRegistry) as OrgPolicyKey[]

/** Sets one policy on a values object without a cast; a union key is not checked against its value. */
export const setOrgPolicy = <K extends OrgPolicyKey>(values: OrgPolicyValues, key: K, value: OrgPolicyValues[K]) => {
  values[key] = value
}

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
      setOrgPolicy(values, key, parsed)
    }
  }
  return values
}

/** A policy value as its row stores it. */
export const serializeOrgPolicy = <K extends OrgPolicyKey>(key: K, value: OrgPolicyValues[K]) =>
  orgPolicyRegistry[key].serialize(value)
