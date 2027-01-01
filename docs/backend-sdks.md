# State backend SDKs

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

Install the SDKs for the cloud state backends used by your configuration in
the same project as `terraform-typescript`.

| Backend | Install |
| --- | --- |
| S3 | `npm install @aws-sdk/client-s3 @aws-sdk/client-dynamodb @aws-sdk/credential-providers` |
| GCS | `npm install @google-cloud/storage google-auth-library` |
| AzureRM | `npm install @azure/storage-blob @azure/identity` |
| Kubernetes | `npm install @kubernetes/client-node` |
| Alibaba OSS | `npm install ali-oss @alicloud/credentials tablestore` |
| Tencent COS | `npm install cos-nodejs-sdk-v5 tencentcloud-sdk-nodejs-tag tencentcloud-sdk-nodejs-sts` |
| OCI | `npm install oci-common oci-objectstorage` |

Local, HTTP, Consul, PostgreSQL, in-memory, and HCP state backends are ready
after installing `terraform-typescript`.

The source checkout installs all SDKs with `npm ci` so each backend can be
developed and built.
