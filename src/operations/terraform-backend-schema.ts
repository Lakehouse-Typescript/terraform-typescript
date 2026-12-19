// Backend attribute names for Terraform 1.17.3.
const backendFields: Readonly<Record<string, string>> = {
  azurerm: "access_key ado_pipeline_service_connection_id client_certificate " +
    "client_certificate_password client_certificate_path client_id client_id_file_path " +
    "client_secret client_secret_file_path container_name endpoint environment key " +
    "lookup_blob_endpoint metadata_host msi_endpoint oidc_request_token oidc_request_url " +
    "oidc_token oidc_token_file_path resource_group_name sas_token snapshot " +
    "storage_account_name subscription_id tenant_id use_aks_workload_identity use_azuread_auth " +
    "use_cli use_msi use_oidc",
  consul: "access_token address ca_file cert_file datacenter gzip http_auth key_file lock path scheme",
  cos: "accelerate acl assume_role bucket cam_role_name domain encrypt endpoint key prefix profile " +
    "region secret_id secret_key security_token shared_credentials_dir",
  gcs: "access_token bucket credentials encryption_key impersonate_service_account " +
    "impersonate_service_account_delegates kms_encryption_key prefix storage_custom_endpoint",
  http: "address client_ca_certificate_pem client_certificate_pem client_private_key_pem " +
    "lock_address lock_method password retry_max retry_wait_max retry_wait_min " +
    "skip_cert_verification unlock_address unlock_method update_method username",
  inmem: "lock_id",
  kubernetes: "client_certificate client_key cluster_ca_certificate config_context " +
    "config_context_auth_info config_context_cluster config_path config_paths exec host " +
    "in_cluster_config insecure labels load_config_file namespace password proxy_url " +
    "secret_suffix token username",
  local: "path workspace_dir",
  oci: "auth bucket config_file_profile fingerprint key kms_key_id namespace private_key " +
    "private_key_password private_key_path region sse_customer_algorithm sse_customer_key " +
    "sse_customer_key_sha256 tenancy_ocid user_ocid workspace_key_prefix",
  oss: "access_key acl assume_role assume_role_policy assume_role_role_arn " +
    "assume_role_session_expiration assume_role_session_name bucket ecs_role_name encrypt " +
    "endpoint key prefix profile region secret_key security_token shared_credentials_file " +
    "sts_endpoint tablestore_endpoint tablestore_instance_name tablestore_table",
  pg: "conn_str schema_name skip_index_creation skip_schema_creation skip_table_creation",
  s3: "access_key acl allowed_account_ids assume_role assume_role_with_web_identity bucket " +
    "custom_ca_bundle dynamodb_endpoint dynamodb_table ec2_metadata_service_endpoint " +
    "ec2_metadata_service_endpoint_mode encrypt endpoint endpoints forbidden_account_ids " +
    "force_path_style http_proxy https_proxy iam_endpoint insecure key kms_key_id max_retries " +
    "no_proxy profile region retry_mode secret_key shared_config_files shared_credentials_file " +
    "shared_credentials_files skip_credentials_validation skip_metadata_api_check " +
    "skip_region_validation skip_requesting_account_id skip_s3_checksum sse_customer_key " +
    "sts_endpoint sts_region token use_dualstack_endpoint use_fips_endpoint use_lockfile " +
    "use_path_style workspace_key_prefix",
};

const nestedFields: Readonly<Record<string, string>> = {
  's3.assume_role': 'duration external_id policy policy_arns role_arn session_name source_identity tags transitive_tag_keys',
  's3.assume_role_with_web_identity': 'duration policy policy_arns role_arn session_name web_identity_token web_identity_token_file',
  's3.endpoints': 'dynamodb iam s3 sso sts',
  'kubernetes.exec': 'api_version args command env',
  'oss.assume_role': 'policy role_arn session_expiration session_name',
  'cos.assume_role': 'external_id policy role_arn session_duration session_name',
};

export function supportsPlanBackend(type: string): boolean {
  return Object.hasOwn(backendFields, type);
}

export function planBackendConfig(
  type: string, settings: Readonly<Record<string, unknown>>,
): Record<string, unknown> | undefined {
  if (!supportsPlanBackend(type)) return undefined;
  const fields = backendFields[type]!.split(' ');
  if (Object.keys(settings).some((key) => !fields.includes(key))) return undefined;
  const result: Record<string, unknown> = {};
  for (const key of fields) {
    const value = settings[key] ?? null;
    const nested = nestedFields[type + '.' + key]?.split(' ');
    const repeated = key === 'assume_role' && (type === 'oss' || type === 'cos');
    if (!nested) { result[key] = value; continue; }
    if (value === null || repeated && Array.isArray(value) && value.length === 0) {
      result[key] = repeated ? [] : null;
      continue;
    }
    const item = repeated && Array.isArray(value) && value.length === 1 ? value[0] : value;
    if (!isRecord(item) || Object.keys(item).some((name) => !nested.includes(name))) return undefined;
    const object = Object.fromEntries(nested.map((name) => [name, item[name] ?? null]));
    result[key] = repeated ? [object] : object;
  }
  return result;
}

export function readPlanBackendConfig(type: string, value: unknown): Record<string, unknown> | undefined {
  if (!supportsPlanBackend(type) || !isRecord(value)) return undefined;
  const fields = backendFields[type]!.split(' ');
  if (Object.keys(value).some((key) => !fields.includes(key))) return undefined;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === null) continue;
    if (key === 'assume_role' && (type === 'oss' || type === 'cos')) {
      if (!Array.isArray(entry) || entry.length > 1 || entry.length && !isRecord(entry[0])) return undefined;
      if (entry.length) result[key] = withoutNulls(entry[0] as Record<string, unknown>);
    } else {
      result[key] = isRecord(entry) && nestedFields[type + '.' + key] ? withoutNulls(entry) : entry;
    }
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withoutNulls(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== null));
}
