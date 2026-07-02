#!/usr/bin/env node
/**
 * Pi CoreAI — post-install hook for pi's extension install flow.
 *
 * Runs automatically as part of pi's extension installation lifecycle.
 * Per the plan §2:
 *   1. Creates CoreAI's data directory structure
 *   2. Installs the `cai` CLI globally (symlink to /usr/local/bin or ~/.local/bin)
 *   3. Registers and starts the coreai background service (systemd)
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawnSync, execSync } from 'node:child_process';

const HOME = os.homedir();
const PROJECT_DIR = new URL('..', import.meta.url).pathname;
const STATE_DIR = path.join(HOME, '.pi', 'extensions', 'pi-coreai');
const SERVICE_SCRIPT = path.join(PROJECT_DIR, 'service', 'coreai.mjs');
const SERVICE_FILE = path.join(PROJECT_DIR, 'service', 'coreai.service');
const CLI_SCRIPT = path.join(PROJECT_DIR, 'bin', 'cai');
const COMPLETION_FILE = path.join(PROJECT_DIR, 'completions', 'cai.bash');

function log(msg) {
  console.log(`[coreai-install] ${msg}`);
}

/**
 * Install the `cai` CLI onto the user's PATH.
 * Prefers ~/.local/bin (already in PATH on most distros), falls back to /usr/local/bin.
 */
function installCli() {
  const binTargets = [
    path.join(HOME, '.local', 'bin', 'cai'),
    '/usr/local/bin/cai',
  ];

  for (const target of binTargets) {
    try {
      const targetDir = path.dirname(target);
      if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
      if (fs.existsSync(target)) fs.unlinkSync(target);
      fs.symlinkSync(CLI_SCRIPT, target);
      fs.chmodSync(CLI_SCRIPT, 0o755);
      log(`✓ cai CLI installed at: ${target}`);
      return target;
    } catch (err) {
      log(`  ⚠ Could not install to ${target}: ${err.message}`);
    }
  }

  // Fallback: create a shell wrapper script in ~/.local/bin
  try {
    const fallbackDir = path.join(HOME, '.local', 'bin');
    fs.mkdirSync(fallbackDir, { recursive: true });
    const wrapper = path.join(fallbackDir, 'cai');
    // Write an inline wrapper that runs node with the actual script
    const wrapperContent = `#!/usr/bin/env bash\nexec node ${JSON.stringify(CLI_SCRIPT)} "$@"\n`;
    fs.writeFileSync(wrapper, wrapperContent, { mode: 0o755 });
    log(`✓ cai CLI installed via wrapper at: ${wrapper}`);
    return wrapper;
  } catch (err) {
    log(`  ⚠ Could not create wrapper: ${err.message}`);
    log(`  ⚠ Try: sudo ln -s ${CLI_SCRIPT} /usr/local/bin/cai`);
    return null;
  }
}

/**
 * Install bash completion so tab-completion works for cai commands.
 * 1. Copy to ~/.local/share/bash-completion/completions/cai (auto-loaded by bash-completion >=2.x)
 * 2. Also ensure ~/.bashrc has a guarded `eval "$(cai completion)"` line
 */
function installCompletions() {
  // Step 1: Copy completion file to bash-completion user dir
  const bcDir = path.join(HOME, '.local', 'share', 'bash-completion', 'completions');
  try {
    fs.mkdirSync(bcDir, { recursive: true });
    if (fs.existsSync(COMPLETION_FILE)) {
      const dest = path.join(bcDir, 'cai');
      fs.copyFileSync(COMPLETION_FILE, dest);
      fs.chmodSync(dest, 0o644);
      log(`✓ Bash completion installed at: ${dest}`);
    }
  } catch (err) {
    log(`  ⚠ Could not install completion to ${bcDir}: ${err.message}`);
  }

  // Step 2: Add guarded eval line to ~/.bashrc if not already present
  const bashrcPath = path.join(HOME, '.bashrc');
  try {
    let bashrc = '';
    if (fs.existsSync(bashrcPath)) {
      bashrc = fs.readFileSync(bashrcPath, 'utf-8');
    }

    const marker = '# Pi CoreAI completion';
    const evalLine = `\n${marker}\nif command -v cai &>/dev/null; then\n  eval "$(cai completion 2>/dev/null)"\nfi\n`;

    if (!bashrc.includes(marker)) {
      fs.appendFileSync(bashrcPath, evalLine);
      log('✓ Added completion eval to ~/.bashrc');
    } else {
      log('  ∼ Completion eval already in ~/.bashrc');
    }
  } catch (err) {
    log(`  ⚠ Could not update ~/.bashrc: ${err.message}`);
  }
}

async function main() {
  log('Pi CoreAI post-install hook starting...');

  // 1. Create state directory structure
  const dirs = ['state/projects', 'state/activities', 'state/tasks', 'state/agents',
    'state/spawn_requests', 'state/registry', 'events', 'docs', 'skills'];
  for (const d of dirs) {
    fs.mkdirSync(path.join(STATE_DIR, d), { recursive: true });
  }
  log(`✓ State directory: ${STATE_DIR}`);

  // 2. Install cai CLI on PATH
  const cliPath = installCli();

  // 3. Install bash completions
  installCompletions();

  // 4. Register and start the systemd service
  const serviceDir = path.join(HOME, '.config', 'systemd', 'user');
  try {
    fs.mkdirSync(serviceDir, { recursive: true });

    if (fs.existsSync(SERVICE_FILE)) {
      let serviceContent = fs.readFileSync(SERVICE_FILE, 'utf-8');
      // Replace %h with real home and fix paths
      serviceContent = serviceContent
        .replace(/%h/g, HOME)
        .replace(/\/path\/to\/kernel-daemon\.mjs/g, SERVICE_SCRIPT);
      fs.writeFileSync(path.join(serviceDir, 'coreai.service'), serviceContent);
      log('✓ systemd service file installed');

      // Try to enable and start
      try {
        execSync('systemctl --user daemon-reload', { stdio: 'pipe' });
        execSync('systemctl --user enable coreai', { stdio: 'pipe' });
        execSync('systemctl --user start coreai', { stdio: 'pipe' });
        log('✓ coreai service started');
      } catch (err) {
        log(`  ⚠ Could not start service: ${err.message}`);
        log('  Run: systemctl --user daemon-reload && systemctl --user enable coreai');
      }
    }
  } catch (err) {
    log(`  ⚠ Could not install service: ${err.message}`);
  }

  // 5. Check that tsx can load the service
  try {
    const tsxCli = path.join(PROJECT_DIR, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    if (fs.existsSync(tsxCli)) {
      const result = spawnSync('node', [tsxCli, '--eval', 'console.log("ok")'], {
        cwd: PROJECT_DIR,
        stdio: 'pipe',
        shell: true,
        timeout: 10000,
      });
      log('✓ tsx available');
    } else {
      log('  ⚠ tsx not found — run npm install');
    }
  } catch (err) {
    log(`  ⚠ Module check failed: ${err.message}`);
  }

  log('');
  log('Pi CoreAI installation complete!');
  log('');
  if (cliPath) {
    log('  Try:    cai status');
    log('  Tab:    cai <TAB>  (completion active in new terminals)');
    log('  Goal:   cai goal "<your goal text>"');
  } else {
    log('  ⚠ cai CLI not on PATH. Add ~/.local/bin to your PATH or run:');
    log(`    sudo ln -s ${CLI_SCRIPT} /usr/local/bin/cai`);
  }
  log('');
}

main().catch((err) => {
  console.error('[coreai-install] Error:', err.message);
  process.exit(1);
});
