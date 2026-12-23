#!/usr/bin/env node
import { configReportLines, loadConfig, resolveConfigPath } from './config.js';
import { TgNotifierError } from './core/errors.js';
import { startDaemon } from './daemon.js';

function printUsage(): void {
  console.log('tg-notifier — usage: tg-notifier <check|run>');
  console.log('  check  загрузить конфиг, провалидировать, вывести отчёт');
  console.log('  run    запустить демон: MCP endpoint + poll-лупы (SIGTERM/SIGINT — graceful shutdown)');
}

function runCheck(): number {
  try {
    const configPath = resolveConfigPath();
    const config = loadConfig(configPath);
    console.log(`Конфиг: ${configPath}`);
    for (const line of configReportLines(config)) console.log(line);
    console.log('OK');
    return 0;
  } catch (err) {
    if (err instanceof TgNotifierError) {
      console.error(`[${err.code}] ${err.message}`);
    } else {
      console.error(`[ERROR] ${String(err)}`);
    }
    return 1;
  }
}

async function runRun(): Promise<number> {
  let handle;
  try {
    handle = await startDaemon();
  } catch (err) {
    if (err instanceof TgNotifierError) {
      console.error(`[${err.code}] ${err.message}`);
    } else {
      console.error(`[ERROR] ${String(err)}`);
    }
    return 1;
  }
  const shutdown = (): void => {
    console.log('[daemon] shutdown по сигналу…');
    void handle.close().then(() => process.exit(0));
    // жёсткий таймаут на случай зависшего close()
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  console.log(`[daemon] запущен, MCP endpoint: http://127.0.0.1:${handle.port}/mcp`);
  await new Promise<void>(() => {}); // держим процесс живым
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const sub = argv[2];
  if (sub === 'check') return runCheck();
  if (sub === 'run') return runRun();
  if (sub === undefined || sub === '--help' || sub === '-h') {
    printUsage();
    return 0;
  }
  console.error(`Неизвестная субкоманда: ${sub}`);
  printUsage();
  return 1;
}

main(process.argv).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(`[ERROR] ${String(err)}`);
    process.exitCode = 1;
  },
);
