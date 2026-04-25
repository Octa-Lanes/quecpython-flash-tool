#!/usr/bin/env node
'use strict';

/**
 * quecpython-tool — General-purpose QuecPython Flash & Test CLI
 *
 * Works with any Quectel LTE module running QuecPython (EC200/EC600/EC800/EG series).
 * Uses MicroPython raw REPL protocol for reliable file upload and code execution.
 *
 * Commands:
 *   detect                     List connected Quectel ports (USB VID 2C7C)
 *   upload  -p <port>          Upload .py files to device
 *   test    -p <port> [file]   Run a test file on device (or built-in sanity test)
 *   run     -p <port> <file>   Execute a local Python file on device
 *   ls      -p <port> [dir]    List files on device filesystem
 *   clean   -p <port> [files]  Delete files from device
 *   stop    -p <port>           Stop a running QuecPython application (multi-strategy)
 *   at      -p <port> <cmd>    Send a raw AT command
 *   init                       Create a starter quecpython.json config in current dir
 *
 * Project config (quecpython.json — optional):
 *   {
 *     "port":       "COM3",
 *     "baud":       115200,
 *     "remote_dir": "/usr/",
 *     "files":      ["*.py"],
 *     "exclude":    ["flash-tool.js"],
 *     "test_file":  "tests/device_test.py"
 *   }
 *
 * Examples:
 *   node flash-tool.js detect
 *   node flash-tool.js upload -p COM3
 *   node flash-tool.js test   -p COM3 tests/my_tests.py
 *   node flash-tool.js ls     -p COM3 /usr/
 *   node flash-tool.js run    -p COM3 diag.py
 */

const { SerialPort } = require('serialport');
const fs             = require('fs');
const path           = require('path');
const { program }    = require('commander');

// ─── Defaults ────────────────────────────────────────────────────────────

const DEFAULT_BAUD       = 115200;
const DEFAULT_REMOTE_DIR = '/usr/';
const CHUNK_BYTES        = 384;    // raw bytes per upload chunk → ~512 base64 chars
const QUECTEL_VID        = '2c7c'; // USB vendor ID for all Quectel modules
const CONFIG_FILE        = 'quecpython.json';

// Files never uploaded by auto-discovery
const ALWAYS_EXCLUDE = [
  'flash-tool.js', 'quecpython.json', 'package.json', 'package-lock.json',
];

// ─── Project config ───────────────────────────────────────────────────────

function loadConfig() {
  if (!fs.existsSync(CONFIG_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (e) {
    console.error('Warning: Could not parse ' + CONFIG_FILE + ': ' + e.message);
    return {};
  }
}

/**
 * Resolve which .py files to upload.
 * Priority: --files CLI option > config.files glob > all .py in cwd (minus excludes).
 */
function resolveFiles(cliFiles, cfg) {
  if (cliFiles && cliFiles.length > 0) return cliFiles.map(f => path.resolve(f));

  const excludes = new Set([
    ...ALWAYS_EXCLUDE,
    ...(cfg.exclude || []),
  ]);

  const patterns = cfg.files || ['*.py'];
  const found = [];

  for (const pat of patterns) {
    if (pat.includes('*')) {
      // Simple glob: only supports *.ext in current dir for now
      const ext = pat.replace('*', '');
      fs.readdirSync('.')
        .filter(f => f.endsWith(ext) && !excludes.has(f) && !excludes.has(path.basename(f)))
        .forEach(f => found.push(path.resolve(f)));
    } else {
      const abs = path.resolve(pat);
      if (fs.existsSync(abs) && !excludes.has(path.basename(abs))) found.push(abs);
    }
  }

  // Deduplicate
  return [...new Set(found)];
}

// ─── ReplClient ───────────────────────────────────────────────────────────
//
// Drives the MicroPython/QuecPython raw REPL protocol:
//   Ctrl+A  → enter raw REPL   → device prints "raw REPL; CTRL-B to exit\r\n>"
//   <code>\x04 → execute       → device responds "OK<stdout>\x04<stderr>\x04"
//   Ctrl+B  → exit raw REPL    → back to interactive ">>> "

class ReplClient {
  constructor(portPath, baudRate = DEFAULT_BAUD) {
    this.portPath = portPath;
    this.baudRate = baudRate;
    this.port     = null;
    this._buf     = '';
    this._pred    = null;
    this._resolve = null;
    this._reject  = null;
    this._timer   = null;
  }

  open() {
    return new Promise((resolve, reject) => {
      this.port = new SerialPort({
        path: this.portPath,
        baudRate: this.baudRate,
        dataBits: 8,
        parity: 'none',
        stopBits: 1,
        autoOpen: false,
      });
      this.port.on('data', chunk => {
        this._buf += chunk.toString('binary');
        this._tick();
      });
      this.port.on('error', e => { if (this._reject) this._reject(e); });
      this.port.open(err => err ? reject(err) : resolve());
    });
  }

  _tick() {
    if (!this._pred) return;
    const result = this._pred(this._buf);
    if (result !== false) {
      clearTimeout(this._timer);
      const res  = this._resolve;
      this._pred = this._resolve = this._reject = this._timer = null;
      res(result);
    }
  }

  _wait(pred, ms) {
    return new Promise((resolve, reject) => {
      this._pred    = pred;
      this._resolve = resolve;
      this._reject  = reject;
      this._timer   = setTimeout(() => {
        const tail = this._buf.slice(-200);
        this._pred = this._resolve = this._reject = this._timer = null;
        reject(new Error('Timeout (' + ms + 'ms). Last bytes: ' + JSON.stringify(tail)));
      }, ms);
      this._tick();
    });
  }

  _write(data) {
    return new Promise((resolve, reject) =>
      this.port.write(data, err => err ? reject(err) : this.port.drain(resolve))
    );
  }

  /** Interrupt any running code (Ctrl+C ×2) and wait for the >>> prompt. */
  async interrupt() {
    this._buf = '';
    await this._write('\x03');
    await sleep(300);
    await this._write('\x03');
    await this._wait(
      buf => (buf.endsWith('>>> ') || buf.includes('\n>>> ')) ? buf : false,
      2000
    ).catch(() => {});
  }

  /** Enter raw REPL mode (Ctrl+A). Returns true on success. */
  async enterRawRepl() {
    await this.interrupt();
    this._buf = '';
    await this._write('\x01');
    const ok = await this._wait(
      buf => buf.includes('>') ? buf : false,
      3000
    ).then(() => true).catch(() => false);
    // Wait for any trailing banner bytes then clear
    await sleep(150);
    this._buf = '';
    return ok;
  }

  /**
   * Execute Python code in raw REPL mode.
   * Returns { stdout, stderr }.
   *
   * Uses indexOf('OK') rather than startsWith('OK') because the device
   * occasionally prefixes the response with a stale ">" ready prompt.
   */
  async execCode(code, timeoutMs = 30000) {
    this._buf = '';
    await this._write(code + '\x04');

    const raw = await this._wait(buf => {
      const i = buf.indexOf('OK');
      if (i === -1) return false;
      return buf.slice(i + 2).split('\x04').length >= 3 ? buf : false;
    }, timeoutMs);

    const i     = raw.indexOf('OK');
    const parts = raw.slice(i + 2).split('\x04');
    return {
      stdout: parts[0].replace(/\r\n/g, '\n').trim(),
      stderr: parts[1].replace(/\r\n/g, '\n').trim(),
    };
  }

  /** Exit raw REPL back to interactive mode (Ctrl+B). */
  async exitRawRepl() {
    this._buf = '';
    await this._write('\x02');
    await this._wait(
      buf => (buf.endsWith('>>> ') || buf.includes('\n>>> ')) ? buf : false,
      3000
    ).catch(() => {});
  }

  close() {
    return new Promise(resolve => {
      if (this.port?.isOpen) this.port.close(resolve);
      else resolve();
    });
  }
}

// ─── File upload ──────────────────────────────────────────────────────────

/**
 * Upload a Buffer to a path on the device via base64-encoded raw REPL chunks.
 * Prints a progress indicator to stdout.
 */
async function upload(repl, content, remotePath, label) {
  label = label || path.basename(remotePath);
  const total = content.length;

  // Remove existing file (ignore OSError if absent)
  await repl.execCode(
    'try:\n import uos;uos.remove(' + JSON.stringify(remotePath) + ')\nexcept:pass'
  );

  let offset = 0;
  while (offset < total) {
    const chunk = content.slice(offset, offset + CHUNK_BYTES);
    const b64   = chunk.toString('base64');
    const code  = [
      'import ubinascii as _u',
      '_d=_u.a2b_base64(' + JSON.stringify(b64) + ')',
      '_f=open(' + JSON.stringify(remotePath) + ',"ab")',
      '_f.write(_d);_f.close()',
      'del _u,_d,_f',
    ].join('\n');

    const { stderr } = await repl.execCode(code, 15000);
    if (stderr) throw new Error('Upload error at byte ' + offset + ' (' + label + '): ' + stderr);

    offset += CHUNK_BYTES;
    const pct = Math.round(Math.min(offset, total) / total * 100);
    process.stdout.write('\r  ' + label + ': ' + pct + '%   ');
  }

  // Verify file size on device
  const { stdout } = await repl.execCode(
    'import uos;print(uos.stat(' + JSON.stringify(remotePath) + ')[6])'
  );
  const got = parseInt(stdout, 10);
  if (got !== total) {
    throw new Error('Size mismatch for ' + label + ': expected ' + total + ', got ' + got);
  }

  process.stdout.write('\r  ' + label + ': OK (' + total + ' B)\n');
}

// ─── Built-in sanity test (used when no test file is provided) ────────────
//
// Minimal test that verifies the device is alive and the filesystem is accessible.
// Projects should supply their own test file for hardware-specific tests.

const BUILTIN_SANITY_TEST = `
import sys, uos
if '/usr' not in sys.path:
    sys.path.insert(0, '/usr')
_R = []
def _t(name, fn):
    try:
        d = fn()
        _R.append(('PASS', name, str(d) if d is not None else ''))
    except Exception as e:
        _R.append(('FAIL', name, str(e)))

def _t1():
    return sys.version
_t('runtime: Python version', _t1)

def _t2():
    files = uos.listdir('/usr')
    return str(len(files)) + ' file(s) in /usr'
_t('filesystem: /usr readable', _t2)

def _t3():
    f = open('/usr/_qpy_write_test.tmp', 'w')
    f.write('ok')
    f.close()
    uos.remove('/usr/_qpy_write_test.tmp')
    return 'write + delete OK'
_t('filesystem: /usr writable', _t3)

print('RESULTS_BEGIN')
for s, n, d in _R:
    print('{}|{}|{}'.format(s, n, d))
print('RESULTS_END')
`.trimStart();

// ─── Test result parser ───────────────────────────────────────────────────

function parseResults(stdout) {
  const a = stdout.indexOf('RESULTS_BEGIN');
  const b = stdout.indexOf('RESULTS_END');
  if (a === -1 || b === -1) return null;

  return stdout
    .slice(a + 'RESULTS_BEGIN'.length, b)
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.includes('|'))
    .map(l => {
      const i1 = l.indexOf('|');
      const i2 = l.indexOf('|', i1 + 1);
      return { status: l.slice(0, i1), name: l.slice(i1 + 1, i2), detail: l.slice(i2 + 1) };
    });
}

// ─── Sys.path + module cache setup ───────────────────────────────────────
//
// Raw REPL starts with sys.path=[''] — /usr must be added for project imports.
// Optionally evict cached module versions to force a fresh import.

function buildSetupCode(modulesToEvict = []) {
  const evict = modulesToEvict
    .map(m => 'sys.modules.pop(' + JSON.stringify(m) + ', None)')
    .join('\n');
  return 'import sys\nif "/usr" not in sys.path: sys.path.insert(0, "/usr")\n' + evict + '\n';
}

// ─── Helpers ──────────────────────────────────────────────────────────────

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function findQuectelPorts() {
  const all = await SerialPort.list();
  return all.filter(p => p.vendorId && p.vendorId.toLowerCase() === QUECTEL_VID);
}

async function withRepl(portPath, baudRate, fn) {
  const repl = new ReplClient(portPath, baudRate);
  try {
    console.log('Opening ' + portPath + ' at ' + baudRate + ' baud...');
    await repl.open();
    await sleep(300);
    await fn(repl);
  } finally {
    await repl.close();
  }
}

function printRule(char = '─', len = 58) { console.log(char.repeat(len)); }

// ─── AT-port file upload (AT+QFUPL) ──────────────────────────────────────
//
// Uploads files directly via the AT command port using Quectel's AT+QFUPL
// command. This bypasses the Python REPL entirely — use when the running
// application cannot be interrupted (e.g. stuck in utime.sleep loop).
//
// Flow:
//   1. AT+QFUPL="<remote_path>",<size>,60  → device replies "CONNECT"
//   2. Send raw file bytes
//   3. Device replies +QFUPL: <bytes>,<checksum>
//   4. Repeat for each file, then restart with AT+QRST=1

async function uploadViaAt(opts) {
  const cfg       = loadConfig();
  const portPath  = opts.port || cfg.port;
  const baudRate  = parseInt(opts.baud || cfg.baud || DEFAULT_BAUD, 10);
  const remoteDir = opts.dir || cfg.remote_dir || DEFAULT_REMOTE_DIR;
  const files     = resolveFiles(opts.files, cfg);

  if (!portPath) { console.error('Error: --port is required (use the AT port, e.g. COM10)'); process.exitCode = 1; return; }
  if (files.length === 0) { console.error('No files to upload.'); process.exitCode = 1; return; }

  console.log('Uploading via AT+QFUPL on ' + portPath + ' (bypasses REPL)\n');

  let port;
  try {
    port = new SerialPort({ path: portPath, baudRate, autoOpen: false });
    let buf = '';
    port.on('data', chunk => { buf += chunk.toString('binary'); });
    await new Promise((res, rej) => port.open(e => e ? rej(e) : res()));

    const writeRaw = data => new Promise((res, rej) =>
      port.write(data, e => e ? rej(e) : port.drain(res))
    );
    const waitFor = (pattern, timeoutMs) => new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Timeout waiting for "' + pattern + '". Got: ' + JSON.stringify(buf.slice(-120)))), timeoutMs);
      const check = setInterval(() => {
        if (buf.includes(pattern)) { clearTimeout(t); clearInterval(check); resolve(buf); }
      }, 50);
    });
    const sendAt = async (cmd, waitToken = 'OK', timeoutMs = 5000) => {
      buf = '';
      await writeRaw(cmd + '\r\n');
      return waitFor(waitToken, timeoutMs).catch(() => buf);
    };

    // Verify AT port is responsive
    const atResp = await sendAt('AT');
    if (!atResp.includes('OK')) {
      throw new Error('AT port not responding. Ensure --port is the AT port (e.g. COM10), not the REPL port.');
    }

    let allOk = true;
    for (const localPath of files) {
      if (!fs.existsSync(localPath)) { console.log('  Skipping ' + path.basename(localPath) + ' (not found)'); continue; }
      const content    = fs.readFileSync(localPath);
      const remotePath = remoteDir + path.basename(localPath);
      const label      = path.basename(localPath);

      process.stdout.write('  ' + label + ' (' + content.length + ' B)... ');

      // Delete existing file (ignore errors)
      await sendAt('AT+QFDEL="' + remotePath + '"').catch(() => {});
      await sleep(300);

      // Initiate upload: AT+QFUPL="path",size,timeout_seconds
      buf = '';
      await writeRaw('AT+QFUPL="' + remotePath + '",' + content.length + ',60\r\n');
      let connectResp;
      try { connectResp = await waitFor('CONNECT', 8000); }
      catch (e) { process.stdout.write('FAIL (no CONNECT: ' + e.message + ')\n'); allOk = false; continue; }

      // Send file content as raw bytes
      await writeRaw(content);

      // Wait for upload confirmation: +QFUPL: <bytes>,<checksum>
      let result;
      try { result = await waitFor('+QFUPL:', 30000); }
      catch (e) { process.stdout.write('FAIL (no confirmation: ' + e.message + ')\n'); allOk = false; continue; }

      const match   = result.match(/\+QFUPL:\s*(\d+)/);
      const written = match ? parseInt(match[1], 10) : -1;

      if (written === content.length) {
        process.stdout.write('OK\n');
      } else {
        process.stdout.write('MISMATCH (wrote ' + written + ' of ' + content.length + ')\n');
        allOk = false;
      }
      await sleep(200);
    }

    if (allOk) {
      console.log('\nAll files uploaded. Restarting device...');
      await sendAt('AT+QRST=1', 'OK', 3000).catch(() => {});
      console.log('Done. Wait ~10 s then run: node flash-tool.js test -p <REPL_PORT>');
    } else {
      console.log('\nSome files failed. Check AT port and retry.');
      process.exitCode = 1;
    }

  } catch (e) {
    console.error('\nAT upload failed: ' + e.message);
    process.exitCode = 1;
  } finally {
    if (port && port.isOpen) port.close();
  }
}

// ─── CLI ──────────────────────────────────────────────────────────────────

program
  .name('quecpython-tool')
  .description('General-purpose QuecPython flash & test CLI for Quectel LTE modules')
  .version('2.0.0');

// ── detect ────────────────────────────────────────────────────────────────
program
  .command('detect')
  .description('List connected Quectel device serial ports (USB VID 2C7C)')
  .action(async () => {
    const qports = await findQuectelPorts();
    if (qports.length === 0) {
      console.log('No Quectel devices found.\n\nAll ports:');
      const all = await SerialPort.list();
      all.length === 0
        ? console.log('  (none connected)')
        : all.forEach(p => console.log('  ' + p.path.padEnd(12) + ' VID:' + (p.vendorId || '?') + '  ' + (p.manufacturer || '')));
      console.log('\nCheck USB cable and module power.');
    } else {
      console.log('\nFound ' + qports.length + ' Quectel port(s):\n');
      qports.forEach((p, i) =>
        console.log('  [' + i + '] ' + p.path.padEnd(12) + ' PID:' + p.productId + '  ' + (p.manufacturer || ''))
      );
      const repl = qports[qports.length - 1].path;
      console.log('\nREPL port is usually the last one. Try:');
      console.log('  node flash-tool.js upload -p ' + repl);
      console.log('  node flash-tool.js test   -p ' + repl);
    }
  });

// ── init ──────────────────────────────────────────────────────────────────
program
  .command('init')
  .description('Create a starter quecpython.json config in the current directory')
  .action(async () => {
    if (fs.existsSync(CONFIG_FILE)) {
      console.log(CONFIG_FILE + ' already exists. Delete it first to re-initialise.');
      return;
    }
    const ports   = await findQuectelPorts();
    const portHint = ports.length > 0 ? ports[ports.length - 1].path : 'COM3';
    const cfg = {
      port:       portHint,
      baud:       115200,
      remote_dir: '/usr/',
      files:      ['*.py'],
      exclude:    ['flash-tool.js', 'diag.py'],
      test_file:  '',
    };
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    console.log('Created ' + CONFIG_FILE);
    console.log('Edit it then run: node flash-tool.js upload -p ' + portHint);
  });

// ── upload ────────────────────────────────────────────────────────────────
program
  .command('upload')
  .description('Upload Python files to the device')
  .option('-p, --port <path>',    'Serial port — REPL port normally, AT port when --via-at')
  .option('-b, --baud <rate>',    'Baud rate', String(DEFAULT_BAUD))
  .option('-d, --dir <dir>',      'Remote directory on device (overrides config)')
  .option('-f, --files <f...>',   'Specific local files to upload')
  .option('--via-at',             'Upload via AT+QFUPL (AT port, bypasses REPL — use when app is stuck)')
  .action(async opts => {
    if (opts.viaAt) { await uploadViaAt(opts); return; }
    const cfg        = loadConfig();
    const portPath   = opts.port   || cfg.port;
    const baudRate   = parseInt(opts.baud || cfg.baud || DEFAULT_BAUD, 10);
    const remoteDir  = opts.dir    || cfg.remote_dir || DEFAULT_REMOTE_DIR;

    if (!portPath) { console.error('Error: --port is required (or set "port" in ' + CONFIG_FILE + ')'); process.exitCode = 1; return; }

    const files = resolveFiles(opts.files, cfg);
    if (files.length === 0) { console.error('No .py files found to upload.'); process.exitCode = 1; return; }

    try {
      await withRepl(portPath, baudRate, async repl => {
        console.log('Interrupting device...');
        await repl.interrupt();
        console.log('Entering raw REPL mode...');
        if (!await repl.enterRawRepl()) throw new Error('Could not enter raw REPL. Check port selection.');

        console.log('\nUploading ' + files.length + ' file(s) to ' + remoteDir + ':\n');
        for (const f of files) {
          if (!fs.existsSync(f)) { console.log('  ' + path.basename(f) + ': skipped (not found)'); continue; }
          await upload(repl, fs.readFileSync(f), remoteDir + path.basename(f), path.basename(f));
        }

        await repl.exitRawRepl();
        console.log('\nUpload complete. Power-cycle or Ctrl+D in REPL to run new code.');
      });
    } catch (e) { console.error('\nUpload failed: ' + e.message); process.exitCode = 1; }
  });

// ── test ──────────────────────────────────────────────────────────────────
program
  .command('test [testfile]')
  .description('Run a test file on the device (uses built-in sanity test if no file given)')
  .option('-p, --port <path>',    'Serial port (REPL port)')
  .option('-b, --baud <rate>',    'Baud rate', String(DEFAULT_BAUD))
  .option('--upload',             'Upload project files before testing', false)
  .option('--evict <mods...>',    'Module names to evict from sys.modules before test')
  .option('--no-cleanup',         'Keep temporary test file on device after run')
  .action(async (testfile, opts) => {
    const cfg      = loadConfig();
    const portPath = opts.port || cfg.port;
    const baudRate = parseInt(opts.baud || cfg.baud || DEFAULT_BAUD, 10);
    const tfPath   = testfile || cfg.test_file || null;

    if (!portPath) { console.error('Error: --port is required (or set "port" in ' + CONFIG_FILE + ')'); process.exitCode = 1; return; }

    const TEMP = '/usr/_qpy_test_runner.py';

    try {
      await withRepl(portPath, baudRate, async repl => {
        console.log('Interrupting device...');
        await repl.interrupt();
        console.log('Entering raw REPL mode...\n');
        if (!await repl.enterRawRepl()) throw new Error('Could not enter raw REPL.');

        // Optional: upload project files first
        if (opts.upload) {
          const files = resolveFiles(null, cfg);
          if (files.length > 0) {
            console.log('Uploading project files...\n');
            const remoteDir = cfg.remote_dir || DEFAULT_REMOTE_DIR;
            for (const f of files) {
              if (!fs.existsSync(f)) continue;
              await upload(repl, fs.readFileSync(f), remoteDir + path.basename(f), path.basename(f));
            }
            console.log('');
          }
        }

        // Determine test code
        let testCode;
        if (tfPath && fs.existsSync(tfPath)) {
          testCode = fs.readFileSync(tfPath, 'utf8');
          console.log('Test file: ' + tfPath);
        } else if (tfPath && !fs.existsSync(tfPath)) {
          throw new Error('Test file not found: ' + tfPath);
        } else {
          testCode = BUILTIN_SANITY_TEST;
          console.log('Running built-in sanity test (no test file specified).');
        }

        // Upload test runner to device
        console.log('Uploading test runner...');
        await upload(repl, Buffer.from(testCode, 'utf8'), TEMP, path.basename(TEMP));

        // Build exec command: setup sys.path, evict requested modules, then exec
        const modules = opts.evict || [];
        const setup   = buildSetupCode(modules);
        console.log('\nRunning tests...\n');

        const { stdout, stderr } = await repl.execCode(
          setup + 'exec(open(' + JSON.stringify(TEMP) + ').read())',
          120000
        );

        // Cleanup temp file
        if (opts.cleanup !== false) {
          await repl.execCode('try:\n import uos;uos.remove(' + JSON.stringify(TEMP) + ')\nexcept:pass').catch(() => {});
        }

        if (stderr) console.error('Device stderr:\n' + stderr + '\n');

        const results = parseResults(stdout);
        if (!results) {
          console.error('Could not parse test output (missing RESULTS_BEGIN/END markers).');
          console.error('Raw output:\n' + stdout);
          process.exitCode = 1;
          await repl.exitRawRepl();
          return;
        }

        printRule();
        let pass = 0, fail = 0;
        for (const r of results) {
          const icon   = r.status === 'PASS' ? '✓' : '✗';
          const detail = r.detail ? '  → ' + r.detail : '';
          console.log('  ' + icon + ' [' + r.status + '] ' + r.name + detail);
          r.status === 'PASS' ? pass++ : fail++;
        }
        printRule();
        console.log('  ' + pass + ' passed, ' + fail + ' failed\n');

        await repl.exitRawRepl();
        if (fail > 0) process.exitCode = 1;
      });
    } catch (e) { console.error('\nTest failed: ' + e.message); process.exitCode = 1; }
  });

// ── run ───────────────────────────────────────────────────────────────────
program
  .command('run <file>')
  .description('Execute a local Python file on the device and print its output')
  .option('-p, --port <path>',  'Serial port (REPL port)')
  .option('-b, --baud <rate>',  'Baud rate', String(DEFAULT_BAUD))
  .option('-t, --timeout <ms>', 'Execution timeout (ms)', '60000')
  .option('--no-path-fix',      'Skip adding /usr to sys.path')
  .action(async (file, opts) => {
    const cfg      = loadConfig();
    const portPath = opts.port || cfg.port;
    const baudRate = parseInt(opts.baud || cfg.baud || DEFAULT_BAUD, 10);

    if (!portPath) { console.error('Error: --port is required'); process.exitCode = 1; return; }

    try {
      const code    = fs.readFileSync(path.resolve(file), 'utf8');
      const wrapped = opts.pathFix === false ? code : buildSetupCode() + code;

      await withRepl(portPath, baudRate, async repl => {
        await repl.interrupt();
        if (!await repl.enterRawRepl()) throw new Error('Cannot enter raw REPL.');

        const { stdout, stderr } = await repl.execCode(wrapped, parseInt(opts.timeout, 10));
        if (stdout) process.stdout.write(stdout + '\n');
        if (stderr) { process.stderr.write(stderr + '\n'); process.exitCode = 1; }

        await repl.exitRawRepl();
      });
    } catch (e) { console.error('Run failed: ' + e.message); process.exitCode = 1; }
  });

// ── ls ────────────────────────────────────────────────────────────────────
program
  .command('ls [dir]')
  .description('List files on the device filesystem (default: /usr/)')
  .option('-p, --port <path>', 'Serial port (REPL port)')
  .option('-b, --baud <rate>', 'Baud rate', String(DEFAULT_BAUD))
  .action(async (dir, opts) => {
    const cfg      = loadConfig();
    const portPath = opts.port || cfg.port;
    const baudRate = parseInt(opts.baud || cfg.baud || DEFAULT_BAUD, 10);
    const target   = dir || DEFAULT_REMOTE_DIR;

    if (!portPath) { console.error('Error: --port is required'); process.exitCode = 1; return; }

    try {
      await withRepl(portPath, baudRate, async repl => {
        await repl.interrupt();
        if (!await repl.enterRawRepl()) throw new Error('Cannot enter raw REPL.');

        const code = [
          'import uos',
          'for f in uos.listdir(' + JSON.stringify(target) + '):',
          '    try:',
          '        sz=uos.stat(' + JSON.stringify(target) + '+f)[6]',
          '        print("  {:>8} {}".format(sz, f))',
          '    except:',
          '        print("           " + f)',
        ].join('\n');

        const { stdout, stderr } = await repl.execCode(code, 10000);
        console.log(target);
        if (stdout) console.log(stdout);
        if (stderr) console.error(stderr);

        await repl.exitRawRepl();
      });
    } catch (e) { console.error('ls failed: ' + e.message); process.exitCode = 1; }
  });

// ── clean ─────────────────────────────────────────────────────────────────
program
  .command('clean [files...]')
  .description('Delete files from the device (defaults to all uploaded project files)')
  .option('-p, --port <path>', 'Serial port (REPL port)')
  .option('-b, --baud <rate>', 'Baud rate', String(DEFAULT_BAUD))
  .option('-d, --dir <dir>',   'Remote directory', DEFAULT_REMOTE_DIR)
  .action(async (files, opts) => {
    const cfg      = loadConfig();
    const portPath = opts.port || cfg.port;
    const baudRate = parseInt(opts.baud || cfg.baud || DEFAULT_BAUD, 10);
    const remDir   = opts.dir || cfg.remote_dir || DEFAULT_REMOTE_DIR;

    if (!portPath) { console.error('Error: --port is required'); process.exitCode = 1; return; }

    const targets = files.length > 0
      ? files.map(f => f.includes('/') ? f : remDir + path.basename(f))
      : resolveFiles(null, cfg).map(f => remDir + path.basename(f));

    if (targets.length === 0) { console.log('Nothing to delete.'); return; }

    try {
      await withRepl(portPath, baudRate, async repl => {
        await repl.interrupt();
        if (!await repl.enterRawRepl()) throw new Error('Cannot enter raw REPL.');

        for (const t of targets) {
          const { stderr } = await repl.execCode(
            'try:\n import uos;uos.remove(' + JSON.stringify(t) + ');print("deleted: ' + t + '")\nexcept Exception as e:\n print("skip: ' + t + ' -",e)'
          );
          const { stdout } = await repl.execCode(
            'import uos\ntry:\n uos.stat(' + JSON.stringify(t) + ')\n print("still exists: ' + t + '")\nexcept:\n print("deleted: ' + t + '")'
          );
          console.log(' ', stdout || stderr);
        }

        await repl.exitRawRepl();
      });
    } catch (e) { console.error('Clean failed: ' + e.message); process.exitCode = 1; }
  });

// ── stop ──────────────────────────────────────────────────────────────────
//
// Stops a running QuecPython application using three escalating strategies:
//
//  Strategy 1 — Rapid Ctrl+C burst (REPL port)
//    Sends \x03 every 50 ms for up to 6 seconds, watching for >>> prompt.
//    Works when Python is executing opcodes (NOT during utime.sleep).
//
//  Strategy 2 — Raw REPL soft-reset (REPL port)
//    Sends Ctrl+A (enter raw REPL) then Ctrl+D (soft reset).
//    Ctrl+A is handled at a lower level than KeyboardInterrupt and can
//    interrupt even during sleep on some QuecPython builds.
//
//  Strategy 3 — AT command stop (AT port, if provided via --at-port)
//    Tries AT+QPYEND and AT+QPYRUN=0 which exist in some firmware versions.
//    Falls back gracefully if not supported.

program
  .command('stop')
  .description('Stop a running QuecPython application and return to REPL')
  .requiredOption('-p, --port <path>', 'Serial REPL port (e.g. COM13)')
  .option('-a, --at-port <path>',     'AT command port for fallback (e.g. COM10)')
  .option('-b, --baud <rate>',        'Baud rate', String(DEFAULT_BAUD))
  .action(async opts => {
    const cfg      = loadConfig();
    const portPath = opts.port || cfg.port;
    const atPort   = opts.atPort || null;
    const baudRate = parseInt(opts.baud || cfg.baud || DEFAULT_BAUD, 10);

    if (!portPath) { console.error('Error: --port is required'); process.exitCode = 1; return; }

    let port;
    try {
      port = new SerialPort({ path: portPath, baudRate, autoOpen: false });
      let buf = '';
      port.on('data', chunk => { buf += chunk.toString('binary'); });
      await new Promise((res, rej) => port.open(e => e ? rej(e) : res()));
      console.log('Opened ' + portPath);

      const hasPrompt = () =>
        buf.endsWith('>>> ') || buf.includes('\n>>> ') ||
        buf.includes('\r\n>>> ') || buf.endsWith('>');

      const writeRaw = data => new Promise((res, rej) =>
        port.write(data, e => e ? rej(e) : port.drain(res))
      );

      const waitPrompt = ms => new Promise(resolve => {
        const deadline = Date.now() + ms;
        const check = () => {
          if (hasPrompt()) { resolve(true); return; }
          if (Date.now() >= deadline) { resolve(false); return; }
          setTimeout(check, 30);
        };
        check();
      });

      // ── Strategy 1: Rapid Ctrl+C burst ──────────────────────────────────
      console.log('\nStrategy 1: Rapid Ctrl+C burst (6 s)...');
      buf = '';
      const burst = Date.now() + 6000;
      while (Date.now() < burst) {
        await writeRaw('\x03');
        await sleep(50);
        if (hasPrompt()) break;
      }
      if (hasPrompt()) {
        console.log('  SUCCESS — >>> prompt received');
        port.close();
        return;
      }
      console.log('  No response.');

      // ── Strategy 2: Raw REPL soft-reset (Ctrl+A then Ctrl+D) ────────────
      console.log('\nStrategy 2: Raw REPL soft-reset (Ctrl+A + Ctrl+D)...');
      buf = '';
      // Send Ctrl+A to enter raw REPL (handled at lower level than KeyboardInterrupt)
      for (let i = 0; i < 5; i++) {
        await writeRaw('\x03');  // interrupt first
        await sleep(80);
        await writeRaw('\x01');  // enter raw REPL
        await sleep(80);
      }
      const gotRaw = await waitPrompt(3000);
      if (gotRaw) {
        // Now send Ctrl+D for soft reset
        buf = '';
        await writeRaw('\x04');
        const gotReset = await waitPrompt(4000);
        if (gotReset) {
          console.log('  SUCCESS — soft reset via raw REPL');
          port.close();
          return;
        }
      }
      // Try Ctrl+B exit as last resort
      buf = '';
      await writeRaw('\x02');
      if (await waitPrompt(2000)) {
        console.log('  SUCCESS — exited raw REPL mode');
        port.close();
        return;
      }
      console.log('  No response.');

      // ── Strategy 3: AT command stop (requires --at-port) ────────────────
      if (atPort) {
        console.log('\nStrategy 3: AT commands on ' + atPort + '...');
        const atCmds = ['AT+QPYEND', 'AT+QPYRUN=0', 'AT+CFUN=1,1'];
        for (const cmd of atCmds) {
          try {
            const ap = new SerialPort({ path: atPort, baudRate });
            let atBuf = '';
            ap.on('data', d => { atBuf += d.toString(); process.stdout.write(d.toString()); });
            await sleep(300);
            ap.write(cmd + '\r\n');
            await sleep(2000);
            ap.close();
            // After AT command, retry REPL
            buf = '';
            await writeRaw('\x03');
            await sleep(500);
            if (hasPrompt()) {
              console.log('  SUCCESS after ' + cmd);
              port.close();
              return;
            }
          } catch (e) {
            console.log('  ' + cmd + ' error: ' + e.message);
          }
        }
        console.log('  AT commands did not unlock REPL.');
      }

      // ── Strategy 4: AT+CFUN=1,1 reset + timed upload ───────────────────
      //
      // AT+CFUN=1,1 does a full modem reset via AT port. After ~10 s the USB
      // re-enumerates and QuecPython starts — there is a brief window before
      // main.py's while-True establishes where the raw REPL is accessible.
      if (atPort) {
        console.log('\nStrategy 4: AT+CFUN=1,1 reset + timed REPL upload...');
        let resetOk = false;
        try {
          const ap = new SerialPort({ path: atPort, baudRate, autoOpen: false });
          let atBuf = '';
          ap.on('data', d => { atBuf += d.toString(); });
          await new Promise((r, e) => ap.open(err => err ? e(err) : r()));
          await sleep(300);
          ap.write('AT+CFUN=1,1\r\n');
          await sleep(1500);
          resetOk = atBuf.includes('OK');
          ap.close();
        } catch (e) { console.log('  AT port error: ' + e.message); }

        if (!resetOk) {
          console.log('  AT+CFUN=1,1 failed or no response.');
        } else {
          console.log('  Reset sent. Waiting 10 s for USB + QuecPython boot...');
          await sleep(10000);
          let replReady = false;
          for (let i = 0; i < 15 && !replReady; i++) {
            try {
              const rp = new ReplClient(portPath, baudRate);
              await rp.open();
              await sleep(200);
              if (await rp.enterRawRepl()) {
                await rp.exitRawRepl();
                await rp.close();
                replReady = true;
              } else { await rp.close(); }
            } catch (_) {}
            if (!replReady) await sleep(1000);
          }
          if (replReady) {
            console.log('\n  SUCCESS — REPL accessible after AT reset.');
            console.log('  Run: node flash-tool.js upload -p ' + portPath);
            port.close();
            return;
          }
          console.log('  REPL not available after AT reset.');
        }
      }

      // ── All strategies exhausted ─────────────────────────────────────────
      console.log('\nAll strategies exhausted.');
      console.log('  Confirmed working recovery: AT+CFUN=1,1 reset + timed upload:');
      console.log('    node flash-tool.js at -p COM11 "AT+CFUN=1,1" && sleep 10 &&');
      console.log('    node flash-tool.js upload -p ' + portPath);
      console.log('  Or press RESET button then immediately run upload.');
      process.exitCode = 1;

    } catch (e) {
      console.error('stop failed: ' + e.message);
      process.exitCode = 1;
    } finally {
      if (port && port.isOpen) port.close();
    }
  });

// ── at ────────────────────────────────────────────────────────────────────
program
  .command('at <cmd>')
  .description('Send a raw AT command (use the AT port, NOT the REPL port)')
  .option('-p, --port <path>',  'Serial port (AT command port)')
  .option('-b, --baud <rate>',  'Baud rate', String(DEFAULT_BAUD))
  .option('-t, --timeout <ms>', 'Wait time for response (ms)', '3000')
  .action(async (cmd, opts) => {
    const cfg      = loadConfig();
    const portPath = opts.port || cfg.port;
    const baudRate = parseInt(opts.baud || cfg.baud || DEFAULT_BAUD, 10);

    if (!portPath) { console.error('Error: --port is required'); process.exitCode = 1; return; }

    try {
      const port = new SerialPort({ path: portPath, baudRate });
      port.on('data', d => process.stdout.write(d.toString()));
      await sleep(500);
      port.write(cmd + '\r\n');
      await sleep(parseInt(opts.timeout, 10));
      port.close();
    } catch (e) { console.error('AT command failed: ' + e.message); process.exitCode = 1; }
  });

program.parseAsync(process.argv).catch(e => {
  console.error('Fatal: ' + e.message);
  process.exitCode = 1;
});
