provider "aws" {
  region = "ap-southeast-3"
}

resource "aws_s3_bucket" "catalog_exports" {
  bucket = "shop-catalog-exports"
}

resource "aws_s3_bucket_acl" "catalog_exports" {
  bucket = aws_s3_bucket.catalog_exports.id
  acl    = "public-read"
}

resource "aws_s3_bucket" "invoices" {
  bucket = "shop-invoices"
}

resource "aws_s3_bucket_public_access_block" "invoices" {
  bucket                  = aws_s3_bucket.invoices.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_instance" "web" {
  ami           = "ami-0123456789abcdef0"
  instance_type = "t3.small"

  metadata_options {
    http_endpoint = "enabled"
    http_tokens   = "optional"
  }
}
