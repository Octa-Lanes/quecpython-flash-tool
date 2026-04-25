---
description: Deploy, test and debug QuecPython firmware on Quectel LTE modules (EC200/EC600/EC800/EG series) using flash-tool.js. Use when asked to flash, upload, run tests, or fix errors on a QuecPython device.
argument-hint: "[port e.g. COM3] [action: detect|upload|test|fix|all]"
---

# QuecPython Flash & Test Skill

You are helping the user deploy and test QuecPython (MicroPython on Quectel LTE modules).
The tool is `flash-tool.js` in the project root. Run it with `node flash-tool.js <command>`.

## Setup check

Before anything, verify the tool and dependencies are present:
```bash
node flash-tool.js --version          # should print 2.0.0
node flash-tool.js detect             # find connected Quectel ports
```

If `flash-tool.js` is missing, copy it from the lumen-guard-firmware project or create a new one. If `node_modules/` is missing, run `npm install` first (requires `package.json` with `serialport` and `commander` dependencies).

## Standard workflow

Run these steps in order. Each step's output informs the next.

### 1. Detect port
```bash
node flash-tool.js detect
```
Quectel modules expose 2–4 serial ports. The **last port** in the list is usually the REPL port. If all ports return errors, QPYcom or another terminal may be holding the port — close it first.

On Windows, kill blocking processes with:
```bash
powershell -Command "Stop-Process -Name QPYcom -Force -ErrorAction SilentlyContinue"
```

### 2. Upload files
```bash
node flash-tool.js upload -p <REPL_PORT>
```
Reads file list from `quecpython.json` (if present) or auto-discovers all `.py` files in the current directory. Files go to `/usr/` by default.

To upload specific files only:
```bash
node flash-tool.js upload -p COM3 -f config.py sensor.py main.py
```

### 3. Run tests
```bash
node flash-tool.js test -p <REPL_PORT>                    # built-in sanity test
node flash-tool.js test -p <REPL_PORT> tests/device.py    # project test file
node flash-tool.js test -p <REPL_PORT> --upload           # upload then test
```

The test file must print results in this format (so the tool can parse them):
```python
print('RESULTS_BEGIN')
print('PASS|test name|optional detail')
print('FAIL|test name|error message')
print('RESULTS_END')
```

### 4. Run a diagnostic script
```bash
node flash-tool.js run diag.py -p COM3
```

### 5. List device filesystem
```bash
node flash-tool.js ls -p COM3
node flash-tool.js ls -p COM3 /usr/
```

## Project config (quecpython.json)

Create one to avoid repeating `-p PORT` every command:
```bash
node flash-tool.js init
```

Or write it manually:
```json
{
  "port":       "COM3",
  "baud":       115200,
  "remote_dir": "/usr/",
  "files":      ["*.py"],
  "exclude":    ["flash-tool.js", "diag.py"],
  "test_file":  "tests/device_test.py"
}
```

## Error diagnosis and fixes

When a test or upload fails, diagnose by running a targeted script on the device:

```bash
node flash-tool.js run diag.py -p COM3
```

Write `diag.py` to test whatever is failing.

### Common QuecPython errors and how to fix them

**`SyntaxError: invalid syntax` on f-strings**
This QuecPython build does not support f-strings. Replace all `f"..."` with `"...".format(...)`.
```python
# WRONG (f-string)
Logger.info(f"Sensor: {lux:.2f} lux")
# RIGHT
Logger.info("Sensor: {:.2f} lux".format(lux))
```

**`'module' object has no attribute 'X'` on import**
The module name conflicts with a QuecPython built-in. Check with:
```python
import <modname>
print(getattr(<modname>, '__file__', 'BUILT-IN'))
```
If it prints `BUILT-IN`, rename your file (e.g. `utils.py` → `lg_utils.py`) and update all imports.

Known built-in conflicts: `utils` (contains only `crc32`).

**`'Pin' has no attribute 'PULL_NONE'`**
Use `Pin.PULL_DISABLE` instead of `Pin.PULL_NONE`.
Check what's available: `from machine import Pin; print(dir(Pin))`

**`log.LOG_LEVEL` not found**
QuecPython's `log` module exposes level constants directly (`log.INFO`, `log.DEBUG`, etc.), not via a `LOG_LEVEL` dict. Build your own mapping:
```python
_LEVEL_MAP = {"DEBUG": 10, "INFO": 20, "WARNING": 30, "ERROR": 40}
log.basicConfig(level=_LEVEL_MAP.get(level_str, 20))
```

**`no module named 'X'` even though file is uploaded**
Raw REPL starts with `sys.path = ['']` — `/usr/` is not in the path until it is added. The `run` and `test` commands add it automatically. For your own code, prepend:
```python
import sys
if '/usr' not in sys.path: sys.path.insert(0, '/usr')
```

**Stale cached modules from previous boot**
After uploading new files, old versions may be in `sys.modules`. Evict them:
```python
for k in ('config', 'mymodule', 'sensor'):
    sys.modules.pop(k, None)
```
The `test` command accepts `--evict mod1 mod2 ...` to do this automatically.

**`I2C_simulation` — "Parameter setting error"**
The GPIO pin numbers are wrong for this module variant. Use hardware I2C instead:
```python
from machine import I2C
i2c = I2C(0, I2C.STANDARD_MODE)   # channel 0 = I2C0 hardware pins
i2c = I2C(1, I2C.FAST_MODE)       # channel 1 = I2C1 hardware pins
```
To find which channel has your sensor: scan all channels 0–2 at address 0x10 and see which returns `ret=0`.

**Sensor `I2C.read()` returns `-1` on all channels**
Hardware I2C initialized but sensor doesn't respond. Physical causes:
- Sensor board connector not plugged in
- VBATT not reaching sensor board (probe with multimeter)
- Module pinout differs from schematic (e.g. EC800M-CN vs EG800K have different I2C pad positions)

**Port busy / "Unknown error code 170"**
Another process (QPYcom, terminal emulator) holds the port. Close it:
```bash
powershell -Command "Stop-Process -Name QPYcom -Force -ErrorAction SilentlyContinue"
```

**Raw REPL timeout**
Device is running code that can't be interrupted. Hold the RESET button, or power-cycle, then retry.

## Writing a test file

Test files must output `RESULTS_BEGIN` / `RESULTS_END` markers for the tool to parse results. Example structure:
```python
import sys
if '/usr' not in sys.path: sys.path.insert(0, '/usr')

_R = []
def _t(name, fn):
    try:
        d = fn()
        _R.append(('PASS', name, str(d) if d is not None else ''))
    except Exception as e:
        _R.append(('FAIL', name, str(e)))

def test_imports():
    import config, mymodule
    return 'OK'
_t('imports: all modules load', test_imports)

def test_sensor():
    from machine import I2C
    i2c = I2C(1, I2C.STANDARD_MODE)
    data = bytearray(2)
    ret = i2c.read(0x10, bytearray([0x00]), 1, data, 2, 0)
    if ret != 0: raise Exception('I2C read failed ret={}'.format(ret))
    return '0x{:04X}'.format((data[1] << 8) | data[0])
_t('sensor: ALS_CONF register read', test_sensor)

print('RESULTS_BEGIN')
for s, n, d in _R:
    print('{}|{}|{}'.format(s, n, d))
print('RESULTS_END')
```

## Iterative fix loop

When tests fail:
1. Read the exact error message from the test output
2. Apply the fix from the table above (or diagnose with `run diag.py`)
3. Edit the source file
4. Re-upload and re-test: `node flash-tool.js test -p COM3 --upload`
5. Repeat until all tests pass

For hardware failures (I2C, GPIO pin numbers), the fix requires physical inspection or checking the module's QuecPython API guide for the correct pin/channel numbers. Update `config.py` or equivalent and re-test.
