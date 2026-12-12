// Tests for path-traversal.yaml (`opengrep scan --test`). Not compiled or run.
import { readFile } from 'node:fs/promises';
import fs from 'node:fs';
import path, { basename, join, resolve } from 'node:path';

files.get('/files/raw/:name', (req, res) => {
  // ruleid: js-ts.path-traversal.request-to-file-path
  res.sendFile(path.join(uploadDir, req.params.name));
});

files.get('/files/:name', (req, res) => {
  const name = path.basename(req.params.name);
  // ok: js-ts.path-traversal.request-to-file-path
  res.sendFile(name, { root: uploadDir });
});

files.get('/files/rooted/:name', (req, res) => {
  // The root option confines the path even without basename.
  // ok: js-ts.path-traversal.request-to-file-path
  res.sendFile(req.params.name, { root: uploadDir });
});

files.post('/upload', async (request, response) => {
  const target = join('/srv/uploads', String(request.body.file));
  // ruleid: js-ts.path-traversal.request-to-file-path
  fs.writeFileSync(target, request.body.content);
  response.end();
});

files.post('/uploads/:name/publish', (req, res) => {
  // The destination comes from the request: a move can overwrite any file.
  // ruleid: js-ts.path-traversal.request-to-file-path
  fs.renameSync('/srv/incoming/latest', join('/srv/public', req.params.name));
  // ok: js-ts.path-traversal.request-to-file-path
  fs.copyFileSync('/srv/incoming/latest', join('/srv/public', basename(req.params.name)));
  res.end();
});

files.post('/sites/:site/backup', (req, res) => {
  // Copying a whole folder: the source comes from the request.
  // ruleid: js-ts.path-traversal.request-to-file-path
  fs.cp(join('/srv/sites', req.params.site), '/srv/backups/latest', { recursive: true }, () => {});
  // And here the destination.
  // ruleid: js-ts.path-traversal.request-to-file-path
  fs.cpSync('/srv/templates/site', join('/srv/sites', req.params.site), { recursive: true });
  res.end();
});

class FilesController {
  @Get('raw/:name')
  raw(@Param('name') name: string) {
    // ruleid: js-ts.path-traversal.request-to-file-path
    return readFile(join(STORAGE, name), 'utf8');
  }

  @Get(':name')
  read(@Param('name') name: string) {
    const target = resolve(STORAGE, basename(name));
    // ok: js-ts.path-traversal.request-to-file-path
    return readFile(target, 'utf8');
  }

  // Not from the request.
  internal(name: string) {
    // ok: js-ts.path-traversal.request-to-file-path
    return readFile(join(STORAGE, name), 'utf8');
  }
}

async function config() {
  // ok: js-ts.path-traversal.request-to-file-path
  return readFile(join(__dirname, 'config.json'), 'utf8');
}

// FR-TAINT-01: removing "../" once is not a sanitizer.
function cleanOnce(name: string, other: string) {
  // ruleid: js-ts.path-traversal.single-replace-of-dot-dot
  const a = name.replace('../', '');
  // ruleid: js-ts.path-traversal.single-replace-of-dot-dot
  const b = other.replace(/\.\.\//, '');
  // ok: js-ts.path-traversal.single-replace-of-dot-dot
  const c = name.replace('/', '_');
  // ok: js-ts.path-traversal.single-replace-of-dot-dot
  const d = name.replace(/\s+/g, ' ');
  // ok: js-ts.path-traversal.single-replace-of-dot-dot
  const e = require('node:path').basename(name);
  return [a, b, c, d, e];
}
