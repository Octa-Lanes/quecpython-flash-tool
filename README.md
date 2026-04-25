# quecpython-flash-tool

General-purpose CLI for flashing and testing QuecPython firmware on Quectel LTE modules (EC200 / EC600 / EC800 / EG series), with a bundled **Claude Code skill** for AI-assisted firmware development.

## What's included

| File | Purpose |
|------|---------|
| `flash-tool.js` | Node.js CLI — upload, test, run, ls, clean |
| `.claude/commands/quecpython.md` | Claude Code `/quecpython` slash command |
| `package.json` | Node.js dependencies |

## Requirements

- Node.js 18+
- A Quectel module flashed with QuecPython runtime
- USB cable connecting the module

## Installation

```bash
git clone https://github.com/Octa-Lanes/quecpython-flash-tool.git
cd quecpython-flash-tool
npm install
```

## CLI usage

### Find connected module

```bash
node flash-tool.js detect
```

Quectel modules appear with USB vendor ID `2C7C`. The **last port** in the list is usually the REPL port.

### Create project config (optional)

```bash
node flash-tool.js init
```

Generates `quecpython.json` in the current directory with your port, file list, and remote path — so you don't need `-p COM3` on every command.

**quecpython.json format:**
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

### Upload Python files

```bash
node flash-tool.js upload -p COM3
```

Auto-discovers all `.py` files in the current directory, or reads the list from `quecpython.json`. Files are uploaded to `/usr/` on the device via the MicroPython raw REPL protocol (base64-encoded chunks, byte-verified).

Upload specific files only:
```bash
node flash-tool.js upload -p COM3 -f config.py sensor.py main.py
```

### Run tests

```bash
# Built-in sanity test (filesystem + Python version check)
node flash-tool.js test -p COM3

# Project test file
node flash-tool.js test -p COM3 tests/device_test.py

# Upload then test in one step
node flash-tool.js test -p COM3 --upload
```

Test files must output results between `RESULTS_BEGIN` / `RESULTS_END` markers:
```python
print('RESULTS_BEGIN')
print('PASS|test name|optional detail')
print('FAIL|test name|error message')
print('RESULTS_END')
```

See [Writing test files](#writing-test-files) below.

### Run a diagnostic script

```bash
node flash-tool.js run diag.py -p COM3
```

### List device filesystem

```bash
node flash-tool.js ls -p COM3 /usr/
```

### Delete files from device

```bash
node flash-tool.js clean -p COM3                  # delete all uploaded project files
node flash-tool.js clean -p COM3 main.py config.py  # delete specific files
```

### Send AT command

```bash
node flash-tool.js at -p COM10 "AT+CGMR"
```

> Use the **AT port** (not the REPL port) for AT commands.

---

## Claude Code skill

The bundled skill adds a `/quecpython` slash command to Claude Code that automates the entire flash-and-test workflow.

### Install the skill globally

Copy the command file to your Claude Code global commands directory:

**macOS / Linux:**
```bash
mkdir -p ~/.claude/commands
cp .claude/commands/quecpython.md ~/.claude/commands/
```

**Windows:**
```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.claude\commands"
Copy-Item ".claude\commands\quecpython.md" "$env:USERPROFILE\.claude\commands\"
```

### Install per-project only

Copy `.claude/commands/quecpython.md` into your QuecPython project's `.claude/commands/` folder. The command will be available only in that project.

### Using the skill

In any Claude Code session in your QuecPython project:

```
/quecpython
/quecpython COM3 upload
/quecpython COM3 all
```

Claude will:
1. Detect the connected Quectel port
2. Upload your project files
3. Run tests and show results
4. Automatically diagnose and fix common errors

---

## Writing test files

```python
import sys
if '/usr' not in sys.path:
    sys.path.insert(0, '/usr')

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
    if ret != 0:
        raise Exception('I2C read failed ret={}'.format(ret))
    return '0x{:04X}'.format((data[1] << 8) | data[0])
_t('sensor: ALS_CONF register read', test_sensor)

print('RESULTS_BEGIN')
for s, n, d in _R:
    print('{}|{}|{}'.format(s, n, d))
print('RESULTS_END')
```

---

## Common QuecPython pitfalls

| Error | Cause | Fix |
|-------|-------|-----|
| `SyntaxError: invalid syntax` on `f"..."` | f-strings not supported | Use `"{}".format(x)` |
| `'Pin' has no attribute 'PULL_NONE'` | Wrong constant name | Use `Pin.PULL_DISABLE` |
| `'module' object has no attribute 'X'` on import | Module name conflicts with a QuecPython built-in | Rename your file (e.g. `utils.py` → `lg_utils.py`) |
| `no module named 'X'` even after upload | `/usr/` not in `sys.path` in raw REPL | The tool adds it automatically; add `sys.path.insert(0, '/usr')` to your own scripts |
| `I2C_simulation` — "Parameter setting error" | GPIO pin numbers invalid for this module | Switch to hardware `I2C(channel, I2C.STANDARD_MODE)` |
| Port busy / error 170 | Another program holds the port | Close QPYcom / serial monitor first |

---

## How it works

The tool uses the **MicroPython raw REPL protocol**:

1. `Ctrl+A` → enters raw REPL mode
2. Sends Python code + `Ctrl+D` to execute
3. Reads `OK<stdout>\x04<stderr>\x04` response
4. `Ctrl+B` → returns to interactive REPL

File uploads are chunked into 384-byte pieces, base64-encoded, decoded on-device with `ubinascii.a2b_base64()`, and appended to the target file. Each chunk is byte-verified before moving to the next.

---

## Tested modules

| Module | Status |
|--------|--------|
| EC800M-CN | ✓ Confirmed working |
| EG800K | ✓ Schematic reference |

## License

MIT
