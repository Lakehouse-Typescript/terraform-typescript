variable "value" {
  type = string
}

locals {
  label = upper(var.value)
}

resource "terraform_data" "main" {
  input            = local.label
  triggers_replace = var.value

  lifecycle {
    precondition {
      condition     = length(var.value) > 0
      error_message = "The value must be present."
    }
  }
}

resource "terraform_data" "items" {
  for_each = toset(["alpha", "beta"])
  input    = each.key
}

module "child" {
  source  = "./child"
  message = local.label
}

output "message" {
  value = terraform_data.main.output
}

output "child" {
  value = module.child.message
}

check "value" {
  assert {
    condition     = length(var.value) > 0
    error_message = "The value must be present."
  }
}
