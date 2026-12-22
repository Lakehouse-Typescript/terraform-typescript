import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const backendPackages = {
  s3: ['@aws-sdk/client-s3', '@aws-sdk/client-dynamodb', '@aws-sdk/credential-providers'],
  gcs: ['@google-cloud/storage', 'google-auth-library'],
  azurerm: ['@azure/storage-blob', '@azure/identity'],
  kubernetes: ['@kubernetes/client-node'],
  oss: ['ali-oss', '@alicloud/credentials', 'tablestore'],
  cos: ['cos-nodejs-sdk-v5', 'tencentcloud-sdk-nodejs-tag', 'tencentcloud-sdk-nodejs-sts'],
  oci: ['oci-common', 'oci-objectstorage'],
} as const;

type Backend = keyof typeof backendPackages;

export function requireBackendSdk<T>(backend: Backend, name: string): T {
  try {
    return require(name) as T;
  } catch (error) {
    throw backendSdkError(backend, name, error);
  }
}

export async function loadBackendSdk<T>(backend: Backend, name: string, load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    throw backendSdkError(backend, name, error);
  }
}

function backendSdkError(backend: Backend, name: string, error: unknown): unknown {
  if (error instanceof Error && 'code' in error
    && (error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_MODULE_NOT_FOUND')
    && (error.message.startsWith(`Cannot find module '${name}'`) || error.message.startsWith(`Cannot find package '${name}'`))) {
    return new Error(`The ${backend} backend requires its SDKs. Install them with: npm install ${backendPackages[backend].join(' ')}`, { cause: error });
  }
  return error;
}
