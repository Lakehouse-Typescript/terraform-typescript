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
