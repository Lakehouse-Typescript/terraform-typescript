variable "message" {
  type = string
}

resource "terraform_data" "child" {
  input = var.message
}

output "message" {
  value = terraform_data.child.output
}
