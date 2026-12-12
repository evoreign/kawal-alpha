# @kawal/adapter-generic

Generic adapter: Tier 3 coverage for languages without a dedicated adapter (Python, Go, Terraform),
with dependency resolution.

|           |                                                                                                                 |
| --------- | --------------------------------------------------------------------------------------------------------------- |
| Location  | `adapters/generic`                                                                                              |
| Kind      | adapter                                                                                                         |
| Status    | In progress (M1): detection, dependencies (PyPI, Go), fallback normalizer, Python and Go routes and call graphs |
| Milestone | M1 (Tier 3 for every language); code rules run in `@kawal/taint` (ADR-012)                                      |

## Requirements covered

| ID          | Status  | Tests                                                                                  |
| ----------- | ------- | -------------------------------------------------------------------------------------- |
| FR-LANG-05  | Partial | `test/conformance.test.ts` (Python, Go, Terraform files; tier 3)                       |
| FR-LANG-07  | Partial | `test/conformance.test.ts` (passes the M0 conformance kit)                             |
| FR-SCA-01   | Partial | `test/dependencies.test.ts` (requirements*.txt pins, go.mod)                           |
| FR-SCA-02   | Partial | `src/pep440.test.ts` (PEP 440 order for PyPI advisory ranges)                          |
| FR-AUTH-01  | Partial | `src/python-graph.test.ts`, `src/go-routes.test.ts` (Python and Go routes with guards) |
| FR-REACH-01 | Partial | `src/python-graph.test.ts`, `src/go-graph.test.ts` (call graphs, parameter names)      |

## Public API

- `createGenericAdapter(): LanguageAdapter`: owns `.py .pyi .go .tf .tfvars`, `requirements*.txt`,
  `go.mod`, `go.sum`, `pyproject.toml`, `Pipfile`, and the Python lockfiles (`poetry.lock`, `uv.lock`,
  `pdm.lock`, `Pipfile.lock`), outside `node_modules/`, `.venv/`, `venv/`, `__pycache__/`, and `vendor/`.
  Reports the `pypi` and `go` ecosystems from their manifests. Normalizes slices with the core's
  parser-free fallback (indentation kept for Python and YAML). Coverage: `normalizer`,
  `dependencies`, `frameworks`, `callGraph` (tier 3).
- Dependencies:
  - `requirements*.txt`: exact pins only (`==`, `===`, with extras and markers), including
    hash-pinned files from `pip-compile`/`uv --generate-hashes` (`--hash` options and `\` line
    continuations are understood). Ranges, wildcard pins (`==1.4.*`, a prefix match), includes
    (`-r`), editable installs, and URLs are skipped: they don't say which version is installed.
  - A file that can't be read (too large, unreadable) contributes nothing instead of failing the
    scan.
  - `go.mod`: every `require`, single-line or block; `// indirect` means transitive. Versions lose
    the leading `v`, as in OSV's Go records.
  - `poetry.lock`, `uv.lock`, `pdm.lock`, `Pipfile.lock`: the locked registry releases. Git, path, URL, editable and workspace sources (and the project itself) are skipped. A package is direct when the `pyproject.toml` (PEP 621, `[dependency-groups]`, Poetry groups) or `Pipfile` beside the lockfile declares it, matched by PEP 503 name, and then points at that declaration; the rest are transitive. The TOML lockfiles are read line by line (the flat `name`, `version`, `source` pairs of each package table), so nothing in them is evaluated and a damaged file yields fewer packages, never invented ones. Checked against the real lockfiles of Poetry, uv, Pipenv and PDM (75 of 75, 96 of 97 with the project itself skipped, 91 of 91, 101 of 101).
  - Not read yet: `go.sum`, Maven, Cargo.
- Version orders for advisory ranges (`versionOrder`): PEP 440 for PyPI, SemVer for Go (`19.03.9`, with leading zeros, is accepted, as OSV does). An advisory's explicitly listed versions match when equal under that order, so `2015.9.6` matches a listed `2015.09.06` and `0.10.0` a listed `v0.10.0`.
- `comparePep440(a, b)`: PEP 440 order (epoch, release, dev < pre < final < post, local labels);
  sorts PEP 440's reference list exactly. Used for PyPI's `ECOSYSTEM` advisory ranges.
- `normalizePypiName(name)`: PEP 503 names (`PyYAML` and `pyyaml` match).

- `frameworks.routes(repo)` (`src/python-routes.ts`, FR-AUTH-01): Flask and FastAPI routes: a function decorated `@<name>.route("/path", methods=[...])` or `@<name>.get("/path")` (also post, put, patch, delete) where `<name>` is bound to `Flask(...)`, `Blueprint(...)`, `FastAPI(...)`, `APIRouter(...)`, `Sanic(...)` or `Quart(...)`. Guards: the function's other decorators that look like an access check (`@login_required`, `@jwt_required()`), `dependencies=[Depends(...)]` on the route decorator, and `Depends(...)` parameter defaults, when the name looks like one; `@public` and similar mark a route open. Not covered: Django, class-based views, `add_url_rule`, routers mounted elsewhere.
- `frameworks.routes(repo)` for Go (`src/go-routes.ts`, FR-AUTH-01): `x.GET("/p", h)` (gin, echo), `x.Get("/p", h)` (chi, fiber), and `x.HandleFunc("/p", h)` / `x.Handle("/p", h)` (net/http, gorilla; a Go 1.22 pattern `"GET /p"` gives the method, otherwise it is `ALL`). A registration needs a path literal starting with `/` and a handler argument, which keeps `client.Get("/x")` out. Guards: the arguments between the path and the handler whose names look like an access check (`requireAuth`, `middleware.JWT(...)`), and an earlier `x.Use(...)` of one on the same router. Not covered: the prefixes of router groups (the path is as written), routes registered in loops or through variables, and `x.Use` inside functions called from elsewhere. Test files (`_test.go`) are skipped.
- `callGraph.build(repo, routes)` for Go (`src/go-call-graph.ts`, FR-REACH-01): functions and methods (`Type.Method`), and the calls that resolve without types: `f()` to a function of the same package (folder), `pkg.F()` to a package of the repository (found through the module paths of its `go.mod` files), and `r.m()` inside a method whose receiver is `r`. A call inside a closure counts for the function around it. A route that names its handler makes it an entry point. Calls into packages outside the repository are listed apart as `externals`; calls through variables, interfaces, and fields are left out (a missing edge means unknown).
- `callGraph.build(repo, routes)` for Python (`src/python-call-graph.ts`, FR-REACH-01): Python functions and methods, the calls between them that resolve without types (same file; `from .x import f`, `from pkg.mod import f`, `from pkg import mod`, `import pkg.mod as m`; `self.method()`; `self.attr.method()` where `self.attr = ClassName(...)` is assigned in the class; `ClassName(...)` as a call of `__init__`), an edge from a function to the functions defined in it, and the route handlers. Absolute imports are tried from the repository root, `src/`, and each folder above the file. Everything else is left out: a missing edge means unknown. Calls into packages (`yaml.load(...)`, `from yaml import load`) are listed apart as `externals`.
- Every function of both graphs carries `params`, its parameter names in order (`''` for one that is not a plain name, such as `*args`). A Python method's `self` or `cls` is left out, so a position matches the arguments of a call. The facts diff uses them to see a changed signature (FR-DIFF-04).

## Dependencies

- `@kawal/adapter-sdk`: the `LanguageAdapter` and `DependencyProvider` interfaces.
- `@kawal/core`: the fallback normalizer, comparators.
- `@vscode/tree-sitter-wasm` (MIT; already used by the js-ts adapter): the Python and Go grammars, for routes and the call graphs.
