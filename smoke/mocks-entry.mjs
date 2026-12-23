// smoke/mocks-entry.mjs — поднять TG-мок и VK-мок на портах из env (по умолчанию 19001/19002).
// Тонкая обёртка над test/mock-bot-api.mjs и test/mock-vk-api.mjs.
import { createServer } from 'node:http';
import { startMockBot } from '../test/mock-bot-api.mjs';
import { MockVkApi } from '../test/mock-vk-api.mjs';

const tgPort = Number(process.env.TG_MOCK_PORT ?? 19001);
const vkPort = Number(process.env.VK_MOCK_PORT ?? 19002);

/** VK-мок слушает порт из env (встроенный start() слушает :0). */
class FixedPortVk extends MockVkApi {
  constructor(port) {
    super();
    this.fixedPort = port;
  }
  start() {
    return new Promise((resolve, reject) => {
      this.server = createServer((req, res) => {
        this.handle(req, res).catch((err) => {
          try {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error_code: 500, error_msg: String(err) }));
          } catch { /* socket already gone */ }
        });
      });
      this.server.on('error', reject);
      this.server.listen(this.fixedPort, '127.0.0.1', () => {
        const addr = this.server.address();
        this.port = addr.port;
        this.baseUrl = `http://127.0.0.1:${this.port}`;
        resolve(this);
      });
    });
  }
}

const bot = await startMockBot({ port: tgPort });
const vk = new FixedPortVk(vkPort);
await vk.start();

console.log(`mocks started: tg=${bot.baseUrl} vk=${vk.baseUrl}`);

process.on('SIGTERM', async () => { await shutdown(); process.exit(0); });
process.on('SIGINT', async () => { await shutdown(); process.exit(0); });

async function shutdown() {
  try { await bot.close(); } catch { /* ignore */ }
  try { await vk.close(); } catch { /* ignore */ }
}

// держим процесс живым
setInterval(() => {}, 1000);
