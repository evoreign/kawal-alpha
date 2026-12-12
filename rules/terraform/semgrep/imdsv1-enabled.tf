# Tests for imdsv1-enabled.yaml (`opengrep scan --test`). Not applied.
resource "aws_instance" "web" {
  ami           = "ami-0123456789abcdef0"
  instance_type = "t3.small"

  metadata_options {
    http_endpoint = "enabled"
    # ruleid: terraform.aws.imdsv1-enabled
    http_tokens   = "optional"
  }
}

resource "aws_instance" "api" {
  ami           = "ami-0123456789abcdef0"
  instance_type = "t3.small"

  metadata_options {
    # ok: terraform.aws.imdsv1-enabled
    http_tokens = "required"
  }
}
