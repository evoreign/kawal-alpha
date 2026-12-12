# Tests for public-bucket-acl.yaml (`opengrep scan --test`). Not applied.
resource "aws_s3_bucket_acl" "exports" {
  bucket = aws_s3_bucket.exports.id
  # ruleid: terraform.aws.public-bucket-acl
  acl    = "public-read"
}

resource "aws_s3_bucket_acl" "invoices" {
  bucket = aws_s3_bucket.invoices.id
  # ok: terraform.aws.public-bucket-acl
  acl    = "private"
}
