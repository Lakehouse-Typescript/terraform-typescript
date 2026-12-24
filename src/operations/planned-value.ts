import { terraformValuesEqual, type TerraformValue } from '../runtime/value.js';

// Unknown planned values may be resolved during apply. Known values must remain
// unchanged, including known elements inside a partially unknown collection.
export function matchesPlannedValue(planned: TerraformValue, actual: TerraformValue): boolean {
  if (planned.state === 'unknown') {
    return planned.type.kind === 'dynamic' || actual.type.kind === 'dynamic' || planned.type.kind === actual.type.kind;
  }
  if (planned.state !== actual.state) return false;
  if (planned.state === 'null') return true;
  if (planned.type.kind !== actual.type.kind) return false;
  if (planned.type.kind === 'object' || planned.type.kind === 'map') {
    const expected = planned.value as ReadonlyMap<string, TerraformValue>;
    const resolved = actual.value as ReadonlyMap<string, TerraformValue>;
    return expected.size === resolved.size && [...expected].every(([key, value]) => {
      const other = resolved.get(key);
      return other !== undefined && matchesPlannedValue(value, other);
    });
  }
  if (planned.type.kind === 'tuple' || planned.type.kind === 'list' || planned.type.kind === 'set') {
    const expected = planned.value as readonly TerraformValue[];
    const resolved = actual.value as readonly TerraformValue[];
    if (planned.type.kind === 'set') {
      if (resolved.length > expected.length) return false;
      const matched = new Set<number>();
      for (const value of expected) {
        let found = false;
        for (const [index, other] of resolved.entries()) {
          if (matchesPlannedValue(value, other)) {
            found = true;
            matched.add(index);
          }
        }
        if (!found) return false;
      }
      return matched.size === resolved.length;
    }
    if (expected.length !== resolved.length) return false;
    return expected.every((value, index) => matchesPlannedValue(value, resolved[index]!));
  }
  return terraformValuesEqual(planned, actual);
}

export function assertFinalPlanConsistency(initial: TerraformValue, final: TerraformValue, address: string, path = address): void {
  if (initial.state === 'unknown') {
    if (initial.type.kind !== 'dynamic' && initial.type.kind !== final.type.kind) {
      throw new Error(`Provider ${address} returned a value of the wrong type at ${path}.`);
    }
    return;
  }
  if (initial.state !== final.state || initial.type.kind !== final.type.kind) {
    throw new Error(`Provider ${address} changed a known planned value at ${path} during apply planning.`);
  }
  if (initial.state === 'null') return;
  if (initial.type.kind === 'object' || initial.type.kind === 'map') {
    const initialValues = initial.value as ReadonlyMap<string, TerraformValue>;
    const finalValues = final.value as ReadonlyMap<string, TerraformValue>;
    if (initialValues.size !== finalValues.size) throw new Error(`Provider ${address} changed known planned attributes at ${path} during apply planning.`);
    for (const [name, value] of initialValues) {
      const finalValue = finalValues.get(name);
      if (!finalValue) throw new Error(`Provider ${address} removed the planned attribute ${path}.${name} during apply planning.`);
      assertFinalPlanConsistency(value, finalValue, address, `${path}.${name}`);
    }
    return;
  }
  if (initial.type.kind === 'tuple' || initial.type.kind === 'list') {
    const initialValues = initial.value as readonly TerraformValue[];
    const finalValues = final.value as readonly TerraformValue[];
    if (initialValues.length !== finalValues.length) throw new Error(`Provider ${address} changed the planned collection length at ${path} during apply planning.`);
    for (const [index, value] of initialValues.entries()) {
      assertFinalPlanConsistency(value, finalValues[index]!, address, `${path}[${index}]`);
    }
    return;
  }
  if (initial.type.kind === 'set') {
    if (!matchesPlannedValue(initial, final)) {
      throw new Error(`Provider ${address} changed a known planned set at ${path} during apply planning.`);
    }
    return;
  }
  if (!terraformValuesEqual(initial, final)) {
    throw new Error(`Provider ${address} changed a known planned value at ${path} during apply planning.`);
  }
}
