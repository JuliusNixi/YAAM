// Reproduce the test dependencies on a Python version with supported audio
// wheels, without replacing the application's existing virtual environment.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { resolvePython } = require('../src/main/engine');

const root = path.join(__dirname, '..');
const environment = name => path.join(root, 'engine', name);
const interpreter = directory => path.join(directory,
  process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const bootstrap = environment('.venv-test-tools');
const python = resolvePython();
if (!python) {
  console.error('Python 3 was not found.');
  process.exit(1);
}
const run = (command, args, env = process.env) => execFileSync(command, args, {
  cwd: root, env, stdio: 'inherit', windowsHide: true, timeout: 10 * 60 * 1000,
});
try {
  if (!fs.existsSync(interpreter(bootstrap))) run(python, ['-m', 'venv', bootstrap]);
  run(interpreter(bootstrap), ['-m', 'pip', 'install', 'uv']);
  const env = { ...process.env,
    UV_PYTHON_INSTALL_DIR: environment('.test-python'),
    UV_CACHE_DIR: environment('.test-python-cache'),
  };
  run(interpreter(bootstrap), ['-m', 'uv', 'python', 'install', '3.13'], env);
  const target = environment('.venv-tests');
  if (!fs.existsSync(interpreter(target))) {
    run(interpreter(bootstrap), ['-m', 'uv', 'venv', '--python', '3.13', '--managed-python', target], env);
  }
  run(interpreter(bootstrap), ['-m', 'uv', 'pip', 'install', '--python', interpreter(target),
    '-r', path.join(root, 'engine', 'requirements.txt')], env);
} catch (error) {
  console.error(`Could not set up the Python test environment: ${error.message}`);
  process.exitCode = 1;
}
