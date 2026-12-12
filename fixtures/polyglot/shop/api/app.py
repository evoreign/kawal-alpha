import psycopg2
import yaml
from flask import Flask, jsonify, request

app = Flask(__name__)
db = psycopg2.connect("dbname=shop")


@app.post("/import")
def import_catalog():
    catalog = yaml.load(request.data, Loader=yaml.Loader)
    return jsonify(count=len(catalog))


@app.post("/import/safe")
def import_catalog_safe():
    catalog = yaml.safe_load(request.data)
    return jsonify(count=len(catalog))


@app.get("/products")
def products():
    category = request.args.get("category", "")
    with db.cursor() as cursor:
        cursor.execute(f"SELECT id, name FROM products WHERE category = '{category}'")
        return jsonify(cursor.fetchall())


@app.get("/products/<int:product_id>")
def product(product_id):
    with db.cursor() as cursor:
        cursor.execute("SELECT id, name FROM products WHERE id = %s", (product_id,))
        return jsonify(cursor.fetchone())


@app.get("/health")
def health():
    return "ok"
