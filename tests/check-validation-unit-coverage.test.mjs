import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { validateCheckDeclarations } from '../dist/config/checks.js';

test('validates check names, data blocks, assertions, and scoped references', () => {
  const parsed = parseHcl(`data "local_file" "status" {
  filename = "status.txt"
}
check "bad name" {
  unsupported = true
  data "bad name" "status" {
    count = 1
    for_each = {}
    lifecycle {}
  }
  data "local_file" "status" {}
  assert {
    condition = true
    error_message = null
  }
  assert {
    condition = var.ok
    error_message = []
  }
}
check "duplicate" {
  assert {
    condition = var.ok
    error_message = "first"
  }
}
check "duplicate" {
  assert {
    condition = var.ok
    error_message = "second"
  }
}
check "empty" {}
output "leak" {
  value = data.local_file.status.content
}
`);
  assert.deepEqual(parsed.diagnostics, []);
  const diagnostics = validateCheckDeclarations(parsed.body.items);
  const summaries = diagnostics.map((diagnostic) => diagnostic.summary);

  for (const expected of [
    'Invalid check name',
    'Unsupported check configuration',
    'Multiple data resource blocks',
    'Invalid check data resource',
    'Duplicate data configuration',
    'Invalid check data configuration',
    'Invalid error message',
    'Duplicate check block',
    'Zero assert blocks',
    'Invalid reference to check data',
  ]) assert(summaries.includes(expected), `${expected}\n${summaries.join('\n')}`);
});

test('validates declared objects through literal indexes and nested assert blocks', () => {
  const parsed = parseHcl(`top_level = true
variable "ok" {}
module "child" { source = "./child" }
resource "example_item" "item" {}
ephemeral "example_token" "lease" {}
locals { ready = true }
check "valid" {
  data "local_file" "status" { filename = "status.txt" }
  assert {
    condition = var["ok"] && module["child"].ready && resource["example_item"]["item"].id != "" && data["local_file"]["status"].content != "" && ephemeral["example_token"]["lease"].result != "" && local["ready"] && path.module != "" && terraform.workspace != ""
    error_message = "not ready"
  }
}
check "nested" {
  assert {
    condition = var.ok
    error_message = "not ready"
    metadata {}
  }
}
`);
  assert.deepEqual(parsed.diagnostics, []);
  const diagnostics = validateCheckDeclarations(parsed.body.items);
  assert.deepEqual(diagnostics.map((diagnostic) => diagnostic.summary), ['Invalid assert block']);
});
