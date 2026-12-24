import { createRequire } from 'node:module';

export const TERRAFORM_CORE_VERSION = '1.17.3';
export const TERRAFORM_STACKS_VERSION = '1.4.0';
export const TERRAFORM_TYPESCRIPT_VERSION: string = createRequire(import.meta.url)('../package.json').version;
