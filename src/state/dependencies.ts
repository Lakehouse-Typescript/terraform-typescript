import { parseTerraformModuleAddress, formatTerraformModuleAddress } from '../modules/address.js';
import { stateAddressDetails } from './move.js';

export function stateDependencyAddress(address: string): string | undefined {
  try {
    const resource = stateAddressDetails(address);
    const module = resource.module ? parseTerraformModuleAddress(resource.module) : [];
    if (!module) return undefined;
    const prefix = formatTerraformModuleAddress(module.map(({ name }) => ({ name })));
    return `${prefix ? `${prefix}.` : ''}${resource.mode === 'data' ? 'data.' : ''}${resource.type}.${resource.name}`;
  } catch {
    return undefined;
  }
}

export function stateDependencyAddresses(addresses: readonly string[]): string[] {
  return [...new Set(addresses.flatMap((address) => {
    const dependency = stateDependencyAddress(address);
    return dependency ? [dependency] : [];
  }))].sort();
}

export function dependencyMatchesAddress(dependency: string, address: string): boolean {
  return dependency === address || address.startsWith(`${dependency}[`)
    || stateDependencyAddress(dependency) === dependency && stateDependencyAddress(address) === dependency;
}
